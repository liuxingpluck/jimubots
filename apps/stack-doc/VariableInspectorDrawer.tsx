/**
 * JimuBots #351 / #354 右侧宽幅浮动变量检视面板（apps/stack-doc/VariableInspectorDrawer.tsx）：
 * 1. 点击任意启动链路或对话链路卡片即刻浮现，520px 宽幅垂直滚动，支持 Esc 与 × 关闭；
 * 2. 提供一键「在 VS Code 打开」按钮（直达 `vscode://file/<sourceRoot>/<file>:<startLine>`）；
 * 3. 采用全宽堆叠变量卡片（彻底告别窄列截断），完整展示真实路径/长工具数组/安全文本，并提供单项与原始 JSON 一键复制。
 */
import * as React from 'react';
import type { StackDocExecKind, StackDocNode } from '../../src/types/StackDoc.ts';
import type { InspectorVariableRow } from './StackDocView.ts';
import * as stackDocView from './StackDocView.ts';

/** 右侧浮动检视面板属性。 */
export interface VariableInspectorDrawerProps {
  readonly node: StackDocNode;                           /** 当前选中的调用栈节点 */
  readonly sourceRoot: string;                           /** 本机源码根目录（来自服务端或本地配置） */
  readonly copiedSource: boolean;                        /** 是否刚复制完源码位置 */
  readonly maskSecrets: boolean;                         /** 是否启用前端「灰化密钥」一键遮罩 */
  readonly onToggleMaskSecrets: () => void;              /** 切换「灰化密钥 / 显示明文」回调 */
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
 * 将变量差异状态映射为清晰中文药丸文案与样式类。
 * @param kind 差异类型。
 * @returns 标签文案与样式类。
 */
function getVarKindBadge(kind: InspectorVariableRow['kind']): {
  readonly label: string;
  readonly cssClass: string;
} {
  if (kind === 'added') return { label: '新增', cssClass: 'is-add' };
  if (kind === 'changed') return { label: '已变更', cssClass: 'is-chg' };
  if (kind === 'removed') return { label: '已移除', cssClass: 'is-rem' };
  if (kind === 'redacted') return { label: '已脱敏', cssClass: 'is-red' };

  return { label: '未变', cssClass: 'is-unchanged' };
}

/**
 * 渲染右侧宽幅固定浮动变量检视面板。
 * @param props 面板属性。
 * @returns React 元素。
 */
export function VariableInspectorDrawer(props: VariableInspectorDrawerProps): React.ReactElement {
  const { node, sourceRoot, copiedSource } = props;
  const [rawJsonOpen, setRawJsonOpen] = React.useState<boolean>(false);
  const [copiedKey, setCopiedKey] = React.useState<string>('');

  React.useEffect(() => {
    setRawJsonOpen(false);
    setCopiedKey('');
  }, [node.id]);

  const handleCopyText = React.useCallback((key: string, text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((cur) => (cur === key ? '' : cur));
    }, 1400);
  }, []);

  const hasCaptured = stackDocView.isCapturedNode(node);
  const onionLayer = stackDocView.classifyOnionLayer(node);
  const coreCheckpoint = stackDocView.getCoreCheckpointInfo(node);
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
            <span className={`sd-onion-badge ${onionLayer.cssClass}`}>
              {onionLayer.label}
            </span>
            {coreCheckpoint !== null && (
              <span className="sd-core-badge">{coreCheckpoint.label}</span>
            )}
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
            <span>真实运行态变量（完整值）</span>
            {hasCaptured && (node.paramsBefore !== null || node.paramsAfter !== null) && (
              <div className="sd-inspector-head-actions">
                <button
                  type="button"
                  className="sd-link-btn"
                  title={props.maskSecrets ? '当前已灰化密钥，点击恢复本机明文显示' : '一键灰化所有敏感密钥以便截图或录屏'}
                  onClick={props.onToggleMaskSecrets}
                >
                  {props.maskSecrets ? '👁 显示明文' : '🙈 灰化密钥'}
                </button>
                <button
                  type="button"
                  className="sd-link-btn"
                  onClick={() => {
                    const rawText = JSON.stringify(
                      { paramsBefore: node.paramsBefore, paramsAfter: node.paramsAfter },
                      null,
                      2,
                    );
                    const safeCopy = props.maskSecrets
                      ? stackDocView.maskSensitiveVariableDisplay('', rawText).text
                      : rawText;
                    handleCopyText('__raw_json__', safeCopy);
                  }}
                >
                  {copiedKey === '__raw_json__' ? '✓ 已复制 JSON' : '复制 JSON'}
                </button>
                <button
                  type="button"
                  className="sd-link-btn"
                  onClick={() => setRawJsonOpen((cur) => !cur)}
                >
                  {rawJsonOpen ? '收起原始 JSON' : '查看原始 JSON'}
                </button>
              </div>
            )}
          </div>

          {rawJsonOpen && hasCaptured && (
            <div className="sd-raw-json-stack">
              <div className="sd-raw-label">进入前 (paramsBefore)</div>
              <pre className={`sd-raw-pre sd-mono${props.maskSecrets ? ' is-masked-secret' : ''}`}>
                {props.maskSecrets
                  ? stackDocView.maskSensitiveVariableDisplay('', JSON.stringify(node.paramsBefore, null, 2)).text
                  : JSON.stringify(node.paramsBefore, null, 2)}
              </pre>
              <div className="sd-raw-label">离开后 (paramsAfter)</div>
              <pre className={`sd-raw-pre sd-mono${props.maskSecrets ? ' is-masked-secret' : ''}`}>
                {props.maskSecrets
                  ? stackDocView.maskSensitiveVariableDisplay('', JSON.stringify(node.paramsAfter, null, 2)).text
                  : JSON.stringify(node.paramsAfter, null, 2)}
              </pre>
            </div>
          )}

          {hasCaptured && variableRows.length > 0 && (
            <div className="sd-var-cards">
              {variableRows.map((row) => {
                const badge = getVarKindBadge(row.kind);
                const beforeDisplay = props.maskSecrets
                  ? stackDocView.maskSensitiveVariableDisplay(row.key, row.before)
                  : { text: row.before, masked: false };
                const afterDisplay = props.maskSecrets
                  ? stackDocView.maskSensitiveVariableDisplay(row.key, row.after)
                  : { text: row.after, masked: false };
                const singleVal = row.after !== '—' ? afterDisplay : beforeDisplay;
                const copyPayload = row.kind === 'removed'
                  ? beforeDisplay.text
                  : row.kind === 'changed'
                    ? `Before:\n${beforeDisplay.text}\n\nAfter:\n${afterDisplay.text}`
                    : singleVal.text;
                const copyId = `var:${row.key}`;
                const isKeySensitive = stackDocView.isSensitiveVariableKey(row.key);

                return (
                  <div key={`${node.id}-insp-${row.key}`} className={`sd-var-card is-kind-${row.kind}`}>
                    <div className="sd-var-card-head">
                      <div className="sd-var-card-title">
                        <span className="sd-var-name sd-mono">{row.key}</span>
                        <span className={`sd-var-status-pill ${badge.cssClass}`}>
                          {row.isRedacted || isKeySensitive ? `🔒 ${badge.label}` : badge.label}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="sd-var-copy-btn"
                        title={`复制变量 ${row.key} 的值`}
                        onClick={() => handleCopyText(copyId, copyPayload)}
                      >
                        {copiedKey === copyId ? '✓ 已复制' : '复制'}
                      </button>
                    </div>

                    <div className="sd-var-card-body">
                      {row.kind === 'changed' && (
                        <div className="sd-var-diff-stack">
                          <div className="sd-var-diff-part">
                            <span className="sd-var-sublabel is-before">进入前 (Before)</span>
                            <pre
                              className={`sd-val-block is-before sd-mono${
                                beforeDisplay.masked ? ' is-masked-secret' : ''
                              }`}
                            >
                              {beforeDisplay.text}
                            </pre>
                          </div>
                          <div className="sd-var-diff-part">
                            <span className="sd-var-sublabel is-after">离开后 (After)</span>
                            <pre
                              className={`sd-val-block is-after sd-mono${
                                afterDisplay.masked ? ' is-masked-secret' : ''
                              }`}
                            >
                              {afterDisplay.text}
                            </pre>
                          </div>
                        </div>
                      )}

                      {row.kind === 'removed' && (
                        <div className="sd-var-diff-part">
                          <span className="sd-var-sublabel is-before">进入前 (已移除)</span>
                          <pre
                            className={`sd-val-block is-before sd-mono${
                              beforeDisplay.masked ? ' is-masked-secret' : ''
                            }`}
                          >
                            {beforeDisplay.text}
                          </pre>
                        </div>
                      )}

                      {row.kind !== 'changed' && row.kind !== 'removed' && (
                        <pre
                          className={`sd-val-block sd-mono${
                            singleVal.masked
                              ? ' is-masked-secret'
                              : row.kind === 'added'
                                ? ' is-after'
                                : row.kind === 'redacted'
                                  ? ' is-redacted'
                                  : ''
                          }`}
                        >
                          {singleVal.text}
                        </pre>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {(!hasCaptured || variableRows.length === 0) && (
            <div className="sd-inspector-empty">
              本次运行未经过该函数或尚未采集变量，发一条带 #调试 的消息可触发全链路采集
            </div>
          )}
        </section>

        {((node.docFull ?? node.docSummary).length > 0 || node.signature.length > 0) && (
          <section className="sd-inspector-section">
            <div className="sd-inspector-section-head">
              <span>函数说明与签名</span>
            </div>
            {(node.docFull ?? node.docSummary).length > 0 && (
              <p className="sd-inspector-doc">{node.docFull ?? node.docSummary}</p>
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
