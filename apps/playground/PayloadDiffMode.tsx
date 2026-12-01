/**
 * Playground 载荷对比面板（PayloadDiffMode.tsx）：
 * 对两次模型调用或请求载荷做字段级结构化对比（新增/删除/变更高亮），
 * 优先调用服务端 POST ../api/playground/payload-diff（若离线则无缝降级本地等价脱敏算法），
 * 自动将 api_key / token / password 等敏感字段脱敏为 "***"。
 */
import * as React from 'react';
import type {
  ClientDiffChangeType,
  ClientPayloadDiffEntry,
  ClientPayloadDiffResult,
} from './PayloadDiffAlgo.ts';
import * as diffAlgoMod from './PayloadDiffAlgo.ts';
import * as playgroundDataMod from './PlaygroundData.ts';

/** 差异筛选标签页枚举。 */
type DiffFilterMode = 'all' | 'changed_only' | 'added' | 'removed' | 'changed' | 'masked';

/** 组件入参。 */
export interface PayloadDiffModeProps {
  readonly activeTheme: 'dark' | 'light';
}

/**
 * 格式化任意对比值为紧凑可读 JSON 片段。
 * @param val 脱敏后的值。
 * @returns 可读展示文本。
 */
function formatDiffValue(val: unknown): string {
  if (val === undefined) return '—';
  if (val === null) return 'null';
  if (typeof val === 'string') return JSON.stringify(val);
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);

  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

/**
 * 获取变更类型对应的语义徽章文案。
 * @param changeType 变更类别。
 * @returns 短标签。
 */
function getChangeBadgeLabel(changeType: ClientDiffChangeType): string {
  if (changeType === 'added') return 'ADDED';
  if (changeType === 'removed') return 'REMOVED';
  if (changeType === 'type_changed') return 'TYPE';
  if (changeType === 'changed') return 'CHANGED';

  return 'SAME';
}

/**
 * 根据筛选条件过滤字段差异行。
 * @param entries 全量差异数组。
 * @param filter 当前筛选模式。
 * @returns 过滤后的差异数组。
 */
function filterEntries(
  entries: readonly ClientPayloadDiffEntry[],
  filter: DiffFilterMode,
): readonly ClientPayloadDiffEntry[] {
  if (filter === 'all') return entries;
  if (filter === 'changed_only') return entries.filter((item) => item.changeType !== 'unchanged');
  if (filter === 'added') return entries.filter((item) => item.changeType === 'added');
  if (filter === 'removed') return entries.filter((item) => item.changeType === 'removed');
  if (filter === 'changed') {
    return entries.filter((item) => item.changeType === 'changed' || item.changeType === 'type_changed');
  }

  return entries.filter((item) => item.masked);
}

/**
 * 载荷结构化对比（PayloadDiff）面板主组件。
 * @param props 主题参数。
 * @returns JSX 视图。
 */
export function PayloadDiffMode(props: PayloadDiffModeProps): React.JSX.Element {
  const defaultPreset = diffAlgoMod.PAYLOAD_DIFF_PRESETS[0]!;
  const [leftText, setLeftText] = React.useState<string>(() => JSON.stringify(defaultPreset.left, null, 2));
  const [rightText, setRightText] = React.useState<string>(() => JSON.stringify(defaultPreset.right, null, 2));
  const [authToken, setAuthToken] = React.useState<string>(() => playgroundDataMod.loadSavedWebToken());
  const [filterMode, setFilterMode] = React.useState<DiffFilterMode>('changed_only');
  const [diffResult, setDiffResult] = React.useState<ClientPayloadDiffResult>(() =>
    diffAlgoMod.computeClientPayloadDiff(defaultPreset.left, defaultPreset.right),
  );
  const [sourceTag, setSourceTag] = React.useState<string>('本地脱敏预计算');
  const [parseError, setParseError] = React.useState<string | null>(null);
  const [isRunning, setIsRunning] = React.useState<boolean>(false);

  const runDiff = React.useCallback(
    async (rawLeft: string, rawRight: string): Promise<void> => {
      setParseError(null);
      let parsedLeft: unknown;
      let parsedRight: unknown;
      try {
        parsedLeft = JSON.parse(rawLeft);
      } catch {
        setParseError('左侧基线载荷不是合法的 JSON 格式，请检查括号与引号。');
        return;
      }
      try {
        parsedRight = JSON.parse(rawRight);
      } catch {
        setParseError('右侧对比载荷不是合法的 JSON 格式，请检查括号与引号。');
        return;
      }

      setIsRunning(true);
      try {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'application/json',
        };
        const cleanToken = authToken.trim();
        if (cleanToken.length > 0) {
          headers.authorization = `Bearer ${cleanToken}`;
        }
        const res = await fetch('../api/playground/payload-diff', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            left: parsedLeft,
            right: parsedRight,
            includeUnchanged: true,
          }),
        });
        const body = (await res.json()) as Partial<ClientPayloadDiffResult> & { readonly ok?: boolean };
        if (res.ok && body.ok === true && Array.isArray(body.entries) && body.summary !== undefined) {
          setDiffResult({
            summary: body.summary,
            entries: body.entries,
            maskedLeft: body.maskedLeft,
            maskedRight: body.maskedRight,
          });
          setSourceTag('服务端接口已核验脱敏');
          return;
        }
        setDiffResult(diffAlgoMod.computeClientPayloadDiff(parsedLeft, parsedRight));
        setSourceTag(`客户端脱敏降级（HTTP ${String(res.status)}）`);
      } catch {
        setDiffResult(diffAlgoMod.computeClientPayloadDiff(parsedLeft, parsedRight));
        setSourceTag('客户端本地脱敏计算');
      } finally {
        setIsRunning(false);
      }
    },
    [authToken],
  );

  const initialDiffDoneRef = React.useRef<boolean>(false);
  React.useEffect(() => {
    if (initialDiffDoneRef.current) return;

    initialDiffDoneRef.current = true;
    void runDiff(leftText, rightText);
  }, [leftText, rightText, runDiff]);

  const handleLoadPreset = (presetId: string): void => {
    const matched = diffAlgoMod.PAYLOAD_DIFF_PRESETS.find((p) => p.id === presetId);
    if (matched === undefined) return;

    const nextLeft = JSON.stringify(matched.left, null, 2);
    const nextRight = JSON.stringify(matched.right, null, 2);
    setLeftText(nextLeft);
    setRightText(nextRight);
    void runDiff(nextLeft, nextRight);
  };

  const handleSwapSides = (): void => {
    const nextLeft = rightText;
    const nextRight = leftText;
    setLeftText(nextLeft);
    setRightText(nextRight);
    void runDiff(nextLeft, nextRight);
  };

  const filteredEntries = React.useMemo(
    () => filterEntries(diffResult.entries, filterMode),
    [diffResult.entries, filterMode],
  );

  return (
    <div className={`pg-diff-layout theme-${props.activeTheme}`}>
      {/* 顶部控制栏 */}
      <div className="pg-diff-toolbar">
        <div className="pg-xray-title-group">
          <h2 className="pg-xray-heading">载荷字段级结构化对比（PayloadDiff）</h2>
          <span className="pg-xray-subhint">自动识别新增 / 删除 / 变更字段，凭据字段强制脱敏保护</span>
        </div>

        <div className="pg-diff-actions">
          {diffAlgoMod.PAYLOAD_DIFF_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="pg-btn pg-btn-ghost"
              onClick={() => handleLoadPreset(preset.id)}
            >
              {preset.label}
            </button>
          ))}
          <button type="button" className="pg-btn pg-btn-ghost" onClick={handleSwapSides}>
            ⇄ 交换左右
          </button>
          <input
            type="password"
            className="pg-xray-token-input"
            placeholder="可选远程令牌"
            aria-label="可选访问令牌"
            value={authToken}
            onChange={(ev) => setAuthToken(ev.target.value)}
          />
          <button
            type="button"
            className="pg-btn pg-btn-primary"
            disabled={isRunning}
            onClick={() => void runDiff(leftText, rightText)}
          >
            {isRunning ? '对比中…' : '⚖️ 执行对比'}
          </button>
        </div>
      </div>

      {parseError !== null && (
        <div className="pg-xray-alert" role="alert">
          {parseError}
        </div>
      )}

      {/* 上半区：左右 JSON 载荷输入框 */}
      <div className="pg-diff-editors">
        <div className="pg-diff-editor-pane">
          <div className="pg-output-head">
            <span>📄 基线载荷 (Left / Before)</span>
            <span className="pg-watch-type">JSON</span>
          </div>
          <textarea
            className="pg-diff-textarea"
            spellCheck={false}
            aria-label="左侧基线 JSON 载荷"
            value={leftText}
            onChange={(ev) => setLeftText(ev.target.value)}
          />
        </div>

        <div className="pg-diff-editor-pane">
          <div className="pg-output-head">
            <span>📄 对比载荷 (Right / After)</span>
            <span className="pg-watch-type">JSON</span>
          </div>
          <textarea
            className="pg-diff-textarea"
            spellCheck={false}
            aria-label="右侧对比 JSON 载荷"
            value={rightText}
            onChange={(ev) => setRightText(ev.target.value)}
          />
        </div>
      </div>

      {/* 下半区：结构化字段级对比结果与脱敏标识 */}
      <section className="pg-diff-results-pane" aria-label="字段级对比结果">
        <div className="pg-diff-results-header">
          <div className="pg-diff-filters" role="tablist" aria-label="差异筛选">
            <button
              type="button"
              className={`pg-filter-pill ${filterMode === 'changed_only' ? 'is-active' : ''}`}
              onClick={() => setFilterMode('changed_only')}
            >
              仅看差异 ({diffResult.summary.added + diffResult.summary.removed + diffResult.summary.changed})
            </button>
            <button
              type="button"
              className={`pg-filter-pill ${filterMode === 'all' ? 'is-active' : ''}`}
              onClick={() => setFilterMode('all')}
            >
              全部字段 ({diffResult.summary.totalFields})
            </button>
            <button
              type="button"
              className={`pg-filter-pill tone-added ${filterMode === 'added' ? 'is-active' : ''}`}
              onClick={() => setFilterMode('added')}
            >
              + 新增 ({diffResult.summary.added})
            </button>
            <button
              type="button"
              className={`pg-filter-pill tone-removed ${filterMode === 'removed' ? 'is-active' : ''}`}
              onClick={() => setFilterMode('removed')}
            >
              - 删除 ({diffResult.summary.removed})
            </button>
            <button
              type="button"
              className={`pg-filter-pill tone-changed ${filterMode === 'changed' ? 'is-active' : ''}`}
              onClick={() => setFilterMode('changed')}
            >
              ~ 变更 ({diffResult.summary.changed})
            </button>
            <button
              type="button"
              className={`pg-filter-pill tone-masked ${filterMode === 'masked' ? 'is-active' : ''}`}
              onClick={() => setFilterMode('masked')}
            >
              🔒 已脱敏 ({diffResult.summary.maskedCount})
            </button>
          </div>
          <span className="pg-diff-source-tag">{sourceTag}</span>
        </div>

        <div className="pg-diff-table-scroll">
          {filteredEntries.length === 0 && (
            <div className="pg-output-empty">当前筛选条件下没有差异字段。</div>
          )}

          {filteredEntries.map((entry) => (
            <div key={entry.path} className={`pg-diff-row diff-${entry.changeType}`}>
              <div className="pg-diff-row-head">
                <code className="pg-diff-path">{entry.path}</code>
                <div className="pg-diff-badges">
                  {entry.masked && <span className="pg-diff-shield">🔒 凭据已脱敏</span>}
                  <span className={`pg-diff-type-badge type-${entry.changeType}`}>
                    {getChangeBadgeLabel(entry.changeType)}
                  </span>
                </div>
              </div>

              <div className="pg-diff-row-values">
                {entry.changeType !== 'added' && (
                  <div className="pg-diff-val-box is-before">
                    <span className="pg-diff-val-label">Before</span>
                    <pre className="pg-diff-val-pre">{formatDiffValue(entry.beforeValue)}</pre>
                  </div>
                )}
                {entry.changeType !== 'removed' && (
                  <div className="pg-diff-val-box is-after">
                    <span className="pg-diff-val-label">After</span>
                    <pre className="pg-diff-val-pre">{formatDiffValue(entry.afterValue)}</pre>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
