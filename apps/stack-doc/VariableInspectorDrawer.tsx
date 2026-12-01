/**
 * JimuBots #351 右侧浮动变量检视面板（apps/stack-doc/VariableInspectorDrawer.tsx）：
 * 1. 点击任意启动链路或对话链路卡片即刻浮现，支持 Esc 与 × 关闭；
 * 2. 提供一键「在 VS Code 打开」按钮（直达 `vscode://file/<sourceRoot>/<file>:<startLine>`）；
 * 3. 结构化展示真实运行态变量表（进入前 Before → 离开后 After，高亮新增/变更/删除/脱敏）与可折叠原始 JSON 快照。
 */
import * as React from 'react';
import type { StackDocExecKind, StackDocNode } from '../../src/types/StackDoc.ts';
import * as stackDocView from './StackDocView.ts';

/** 右侧浮动检视面板属性。 */
export interface VariableInspectorDrawerProps {
  readonly node: StackDocNode;                           /** 当前选中的调用栈节点 */
  readonly sourceRoot: string;                           /** 本机源码根目录（来自服务端或本地配置） */
  readonly copiedSource: boolean;                        /** 是否刚复制完源码位置 */
  readonly onCopySource: (node: StackDocNode) => void;   /** 复制源码路径回调 */
  readonly onOpenSettings: () => void;                   /** 引导打开设置弹层配置本地源码路径 */
  readonly onClose: () => void;                          /** 关闭浮动面板回调 */
}

/**
 * 将执行语义枚举映射为中文说明。
 * @param kind 执行语义枚举。
 * @returns 可读中文标签。
 */
function getExecKindChinese(kind: StackDocExecKind): string {
  if (kind === 'entry') return '入口 entry';
  if (kind === 'seq') return '顺序 seq';
  if (kind === 'parallel') return '并发 parallel';
  if (kind === 'gate') return '串行关口 gate';
  if (kind === 'event') return '广播事件 event';

  return 'Rust 壳层 shell';
}

/**
 * 将运行时状态枚举映射为中文标签。
 * @param status 运行时跨度状态。
 * @returns 中文状态文本。
 */
function getStatusLabel(status: string): string {
  if (status === 'ok') return 'ok';
  if (status === 'error') return 'error';
  if (status === 'aborted') return 'aborted';
  if (status === 'bailed') return 'bailed';
  if (status === 'not_observed') return '未启用';

  return status;
}

/**
 * 渲染右侧固定浮动变量检视面板。
 * @param props 面板属性。
 * @returns React 元素。
 */
export function VariableInspectorDrawer(props: VariableInspectorDrawerProps): React.ReactElement {
  const { node, sourceRoot, copiedSource } = props;
  const [rawJsonOpen, setRawJsonOpen] = React.useState<boolean>(false);

  React.useEffect(() => {
    setRawJsonOpen(false);
  }, [node.id]);

  const hasCaptured = stackDocView.isCapturedNode(node);
  const variableRows = React.useMemo(
    () => (hasCaptured ? stackDocView.extractInspectorVariableRows(node) : []),
    [hasCaptured, node],
  );
  const durationText = stackDocView.formatDurationCompact(node.runtimeEvidence?.durationMs);
  const statusText = node.runtimeEvidence !== null ? getStatusLabel(node.runtimeEvidence.status) : '未执行';
  const vscodeUrl = stackDocView.buildVsCodeFileUrl({
    sourceRoot,
    file: node.file,
    startLine: node.startLine,
  });
  const isRealFile = node.file.length > 0 && node.file !== '(runtime)';

  let locationText = node.file;
  if (node.startLine > 0) {
    locationText = node.endLine > node.startLine
      ? `${node.file}:${String(node.startLine)}-${String(node.endLine)}`
      : `${node.file}:${String(node.startLine)}`;
  }

  return (
    <aside className="sd-inspector" aria-label="函数变量与源码检视面板">
      <div className="sd-inspector-head">
        <div className="sd-inspector-title-wrap">
          <div className="sd-inspector-badges">
            <span className={`sd-exec-badge sd-exec-${node.execKind}`}>
              {getExecKindChinese(node.execKind)}
            </span>
            {node.gateOrder !== undefined && (
              <span className="sd-gate-num">关口 {node.gateOrder}</span>
            )}
            {node.instancePath.length > 0 && (
              <span className="sd-inst-pill sd-mono">@{node.instancePath}</span>
            )}
          </div>
          <h2 className="sd-inspector-symbol sd-mono" title={node.symbol}>
            {node.symbol}
          </h2>
        </div>
        <button
          type="button"
          className="sd-inspector-close"
          aria-label="关闭检视面板"
          title="关闭 (Esc)"
          onClick={props.onClose}
        >
          ×
        </button>
      </div>

      <div className="sd-inspector-actions">
        <button
          type="button"
          className="sd-inspector-loc sd-mono"
          title="点击复制源码位置"
          onClick={() => props.onCopySource(node)}
        >
          {copiedSource ? `✓ 已复制 ${locationText}` : locationText}
        </button>

        {isRealFile && vscodeUrl.length > 0 && (
          <a
            className="sd-vscode-btn"
            href={vscodeUrl}
            title={`在 VS Code 中打开 ${locationText}`}
          >
            ↗ 在 VS Code 打开
          </a>
        )}

        {isRealFile && vscodeUrl.length === 0 && (
          <button
            type="button"
            className="sd-vscode-btn is-setup"
            title="点击设置本机源码根路径以启用一键跳转"
            onClick={props.onOpenSettings}
          >
            ⚙ 配置 VS Code 路径
          </button>
        )}
      </div>

      <div className="sd-inspector-body">
        {hasCaptured && node.runtimeEvidence !== null && (
          <div className="sd-inspector-metrics">
            <span className={`sd-metric-chip is-${node.runtimeEvidence.status}`}>
              状态 {statusText}
            </span>
            {durationText.length > 0 && (
              <span className="sd-metric-chip sd-mono">耗时 {durationText}</span>
            )}
            <span className="sd-metric-chip sd-mono">变量 {String(variableRows.length)}</span>
            {node.diffSummary.added > 0 && (
              <span className="sd-diff-pill is-add">+{node.diffSummary.added}</span>
            )}
            {node.diffSummary.changed > 0 && (
              <span className="sd-diff-pill is-chg">~{node.diffSummary.changed}</span>
            )}
            {node.diffSummary.removed > 0 && (
              <span className="sd-diff-pill is-rem">-{node.diffSummary.removed}</span>
            )}
          </div>
        )}

        <section className="sd-inspector-section">
          <div className="sd-inspector-section-head">
            <span>真实运行态变量</span>
            {hasCaptured && (node.paramsBefore !== null || node.paramsAfter !== null) && (
              <button
                type="button"
                className="sd-link-btn"
                onClick={() => setRawJsonOpen((cur) => !cur)}
              >
                {rawJsonOpen ? '收起原始 JSON' : '查看原始 JSON'}
              </button>
            )}
          </div>

          {hasCaptured && variableRows.length > 0 && (
            <div className="sd-var-table-wrap">
              <table className="sd-var-table">
                <thead>
                  <tr>
                    <th>变量名</th>
                    <th>进入前 (Before)</th>
                    <th>离开后 (After)</th>
                  </tr>
                </thead>
                <tbody>
                  {variableRows.map((row) => (
                    <tr key={`${node.id}-insp-${row.key}`} className={`is-kind-${row.kind}`}>
                      <td className="sd-var-col-key sd-mono">
                        <span>{row.key}</span>
                        {row.kind === 'added' && <span className="sd-tag-mini is-add">+</span>}
                        {row.kind === 'changed' && <span className="sd-tag-mini is-chg">~</span>}
                        {row.kind === 'removed' && <span className="sd-tag-mini is-rem">-</span>}
                        {row.isRedacted && <span className="sd-tag-mini is-red">🔒</span>}
                      </td>
                      <td className="sd-var-col-before sd-mono">{row.before}</td>
                      <td className="sd-var-col-after sd-mono">{row.after}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {(!hasCaptured || variableRows.length === 0) && (
            <div className="sd-inspector-empty">
              本次运行未经过该函数或尚未采集变量，发一条带 #调试 的消息可触发全链路采集
            </div>
          )}

          {rawJsonOpen && hasCaptured && (
            <div className="sd-raw-json-stack">
              <div className="sd-raw-label">进入前 (paramsBefore)</div>
              <pre className="sd-raw-pre sd-mono">{JSON.stringify(node.paramsBefore, null, 2)}</pre>
              <div className="sd-raw-label">离开后 (paramsAfter)</div>
              <pre className="sd-raw-pre sd-mono">{JSON.stringify(node.paramsAfter, null, 2)}</pre>
            </div>
          )}
        </section>

        {(node.docSummary.length > 0 || node.signature.length > 0) && (
          <section className="sd-inspector-section">
            <div className="sd-inspector-section-head">
              <span>函数说明与签名</span>
            </div>
            {node.docSummary.length > 0 && (
              <p className="sd-inspector-doc">{node.docSummary}</p>
            )}
            {node.signature.length > 0 && (
              <pre className="sd-inspector-sig sd-mono">{node.signature}</pre>
            )}
          </section>
        )}
      </div>
    </aside>
  );
}
