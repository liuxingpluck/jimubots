/**
 * JimuBots #266 调用栈分层文档主应用（apps/stack-doc/App.tsx）：
 * 1. 顶部 3 标签页：启动链路（Rust 壳 → Main → 就绪）、一轮对话链路（入站 → 四关口 → 回复）、全函数监控架构评审；
 * 2. 在线托管（`/stack-doc/`）自动拉取实时会话清单与合流数据，顶部 Live Runtime Panel 直观呈现当前会话与关键实时变量；
 * 3. 支持 `file://` 静默离线打开、本地 JSON 导入、层级展开药丸、关键词搜索、暗/浅色主题及 `j`/`k`/`←`/`→`/`/`/`e` 快捷键。
 */
import * as React from 'react';
import type {
  StackDocBundle,
  StackDocChain,
  StackDocChainId,
  StackDocNode,
  StackDocSessionSummary,
} from '../../src/types/StackDoc.ts';
import * as archReviewMod from './ArchReviewTab.tsx';
import * as stackDocApi from './StackDocApi.ts';
import * as stackDocView from './StackDocView.ts';
import * as frameCardMod from './StackFrameCard.tsx';

/** 顶层标签页枚举。 */
type ActiveTabId = 'boot' | 'turn' | 'review';

/**
 * 从数据包中按 `chainId` 查找对应调用链。
 * @param bundle 完整数据包。
 * @param chainId 目标链 ID。
 * @returns 匹配的 `StackDocChain` 或 undefined。
 */
function findChain(bundle: StackDocBundle | null, chainId: StackDocChainId): StackDocChain | undefined {
  if (bundle === null) return undefined;

  return bundle.chains.find((chain) => chain.chainId === chainId);
}

/**
 * 检测 boot 链中运行时 `spawn_backend` 实测的启动模式（`DevBun` / `Binary` / 空串）。
 * @param bootChain 启动调用链。
 * @returns 识别到的模式标识。
 */
function detectObservedBootMode(bootChain: StackDocChain | undefined): string {
  if (bootChain === undefined) return '';

  for (const node of bootChain.nodes) {
    if (!node.symbol.includes('spawn_backend')) {
      continue;
    }
    if (node.paramsAfter !== null && typeof node.paramsAfter === 'object' && !Array.isArray(node.paramsAfter)) {
      const modeVal = node.paramsAfter.mode;
      if (typeof modeVal === 'string') return modeVal;
    }
  }
  return '';
}

/**
 * 将在线异常降级码映射为极简提示（离线 `file://` 静默回退，不输出冗余提示）。
 * @param code 降级码。
 * @returns 简短提示或空串。
 */
function formatCompactOnlineNotice(code: string): string {
  if (code === 'unauthenticated') return '需管理员令牌查看实时捕获';
  if (code === 'forbidden' || code === 'insufficient_role') return '当前账号无实时捕获权限';
  if (code === 'trace_disabled') return 'trace 插件未启用';
  if (code === 'playground_disabled') return 'playground 插件未启用';

  return '';
}

/**
 * 渲染 JimuBots #266 调用栈分层文档应用。
 * @returns 根 React 元素。
 */
export function App(): React.ReactElement {
  const staticInitial = React.useMemo(() => stackDocApi.readEmbeddedStaticBundle(), []);
  const isOfflineFile = React.useMemo(() => stackDocApi.isFileProtocol(), []);
  const [bundle, setBundle] = React.useState<StackDocBundle | null>(staticInitial);
  const [activeTab, setActiveTab] = React.useState<ActiveTabId>('boot');
  const [theme, setTheme] = React.useState<'dark' | 'light'>('dark');
  const [authToken, setAuthToken] = React.useState<string>('');
  const [downgradeCode, setDowngradeCode] = React.useState<string>('');
  const [loadingLive, setLoadingLive] = React.useState<boolean>(false);

  //M 会话选择与工具栏状态（精简：仅保留层级展开、搜索框与推理步分段）
  const [sessions, setSessions] = React.useState<readonly StackDocSessionSummary[]>([]);
  const [selectedSessionId, setSelectedSessionId] = React.useState<string>('');
  const [expandDepth, setExpandDepth] = React.useState<number>(5);
  const [overrides, setOverrides] = React.useState<Map<string, boolean>>(() => new Map());
  const [searchQuery, setSearchQuery] = React.useState<string>('');
  const [stepFilter, setStepFilter] = React.useState<string>('all');
  const [selectedNodeId, setSelectedNodeId] = React.useState<string>('');
  const [copiedAnchorId, setCopiedAnchorId] = React.useState<string>('');

  //M 本地 JSON 导入面板状态
  const [importOpen, setImportOpen] = React.useState<boolean>(false);
  const [importText, setImportText] = React.useState<string>('');
  const [importError, setImportError] = React.useState<string>('');

  const searchInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const refreshLive = React.useCallback(
    async (targetTab: ActiveTabId, sessionIdOverride?: string): Promise<void> => {
      if (targetTab === 'review') return;
      if (isOfflineFile) return;

      setLoadingLive(true);
      const sessRes = await stackDocApi.fetchLiveSessions(authToken);
      let effectiveSessionId = sessionIdOverride ?? selectedSessionId;
      if (sessRes.sessions.length > 0) {
        setSessions(sessRes.sessions);
        if (effectiveSessionId.length === 0) {
          effectiveSessionId = sessRes.sessions[0]?.sessionId ?? '';
          if (effectiveSessionId.length > 0) {
            setSelectedSessionId(effectiveSessionId);
          }
        }
      }

      const liveRes = await stackDocApi.fetchLiveStackDoc({
        chainId: targetTab,
        sessionId: targetTab === 'turn' ? effectiveSessionId : '',
        authToken,
      });
      setLoadingLive(false);

      if (liveRes.ok && liveRes.bundle !== undefined) {
        setBundle(liveRes.bundle);
        setDowngradeCode(liveRes.bundle.downgradeReason);
        return;
      }
      setDowngradeCode(liveRes.offlineOrReason);
    },
    [authToken, isOfflineFile, selectedSessionId],
  );

  React.useEffect(() => {
    if (bundle?.evidenceMode === 'imported') return;

    void refreshLive(activeTab);
  }, [activeTab, refreshLive, bundle?.evidenceMode]);

  const activeChain: StackDocChain | undefined = React.useMemo(() => {
    if (activeTab === 'review') return undefined;

    return findChain(bundle, activeTab);
  }, [bundle, activeTab]);

  const runtimeSummary = React.useMemo(
    () => stackDocView.summarizeChainRuntime(activeChain),
    [activeChain],
  );

  const stepTags = React.useMemo(() => {
    if (activeChain === undefined) return [];

    return stackDocView.extractStepTags(activeChain);
  }, [activeChain]);

  const visibleRows = React.useMemo(() => {
    if (activeChain === undefined) return [];

    return stackDocView.computeVisibleRows({
      chain: activeChain,
      filter: {
        expandDepth,
        overrides,
        searchQuery,
        stepFilter,
      },
    });
  }, [activeChain, expandDepth, overrides, searchQuery, stepFilter]);

  const handleToggleExpand = React.useCallback(
    (nodeId: string) => {
      const targetRow = visibleRows.find((r) => r.node.id === nodeId);
      const nextVal = targetRow !== undefined ? !targetRow.isExpanded : true;
      setOverrides((prev) => {
        const copy = new Map(prev);
        copy.set(nodeId, nextVal);
        return copy;
      });
    },
    [visibleRows],
  );

  const handleExpandSubtree = React.useCallback(
    (rootId: string) => {
      if (activeChain === undefined) return;

      const byId = new Map<string, StackDocNode>();
      for (const n of activeChain.nodes) {
        byId.set(n.id, n);
      }
      setOverrides((prev) => {
        const copy = new Map(prev);
        const stack: string[] = [rootId];
        while (stack.length > 0) {
          const curId = stack.pop();
          if (curId === undefined) {
            continue;
          }
          copy.set(curId, true);
          const curNode = byId.get(curId);
          if (curNode !== undefined) {
            for (const cid of curNode.childIds) {
              stack.push(cid);
            }
          }
        }
        return copy;
      });
    },
    [activeChain],
  );

  const handleCopySource = React.useCallback((node: StackDocNode) => {
    let text = node.file;
    if (node.startLine > 0) {
      text = `${node.file}:${String(node.startLine)}-${String(node.endLine)}`;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
    setCopiedAnchorId(node.id);
    window.setTimeout(() => {
      setCopiedAnchorId((cur) => (cur === node.id ? '' : cur));
    }, 1400);
  }, []);

  //M 键盘快捷导航（j / k 上下移动，← / → 折叠/展开，/ 聚焦搜索，e 展开子树）
  React.useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      const tag = (ev.target as HTMLElement | null)?.tagName ?? '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (activeTab === 'review') return;

      if (ev.key === '/') {
        ev.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (visibleRows.length === 0) return;

      const curIdx = visibleRows.findIndex((r) => r.node.id === selectedNodeId);
      if (ev.key === 'j') {
        ev.preventDefault();
        const nextIdx = Math.min(visibleRows.length - 1, curIdx + 1);
        const nextRow = visibleRows[nextIdx];
        if (nextRow !== undefined) {
          setSelectedNodeId(nextRow.node.id);
        }
        return;
      }
      if (ev.key === 'k') {
        ev.preventDefault();
        const prevIdx = Math.max(0, curIdx - 1);
        const prevRow = visibleRows[prevIdx];
        if (prevRow !== undefined) {
          setSelectedNodeId(prevRow.node.id);
        }
        return;
      }
      const currentRow = curIdx >= 0 ? visibleRows[curIdx] : visibleRows[0];
      if (currentRow === undefined) return;

      if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        setOverrides((prev) => {
          const copy = new Map(prev);
          copy.set(currentRow.node.id, true);
          return copy;
        });
        return;
      }
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        setOverrides((prev) => {
          const copy = new Map(prev);
          copy.set(currentRow.node.id, false);
          return copy;
        });
        return;
      }
      if (ev.key === 'e') {
        ev.preventDefault();
        handleExpandSubtree(currentRow.node.id);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, visibleRows, selectedNodeId, handleExpandSubtree]);

  const handleApplyDepth = (depth: number): void => {
    setExpandDepth(depth);
    setOverrides(new Map());
  };

  const handleImportSubmit = (rawText: string): void => {
    const parsed = stackDocView.parseImportedStackDocJson(rawText);
    if (!parsed.ok) {
      setImportError(parsed.message);
      return;
    }
    setImportError('');
    setBundle(parsed.bundle);
    setDowngradeCode('imported_local');
    setImportOpen(false);
  };

  const handleImportFileChange = (ev: React.ChangeEvent<HTMLInputElement>): void => {
    const file = ev.target.files?.[0];
    if (file === undefined) return;

    if (file.size > stackDocView.MAX_IMPORT_BYTES) {
      setImportError('导入文件超过 5 MiB 上限，已拒绝读取');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        handleImportSubmit(reader.result);
      }
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleResetToStatic = (): void => {
    setBundle(staticInitial);
    setDowngradeCode('');
    setImportOpen(false);
    setImportError('');
  };

  const handleSessionChange = (nextSid: string): void => {
    setSelectedSessionId(nextSid);
    setStepFilter('all');
    if (activeTab !== 'turn') {
      setActiveTab('turn');
    }
    void refreshLive('turn', nextSid);
  };

  const evidenceMode = bundle?.evidenceMode ?? 'static_only';
  const runtimeSpanCount = activeChain?.runtimeSpanCount ?? 0;
  const totalNodeCount = activeChain?.nodes.length ?? 0;
  const versionText = bundle !== null ? `v${bundle.meta.appVersion} @ ${bundle.meta.gitCommit}` : '未加载';
  const compactNotice = isOfflineFile ? '' : formatCompactOnlineNotice(downgradeCode);

  let runtimePillClass = 'is-idle';
  let runtimePillText = `调用栈 · ${String(totalNodeCount)} 帧`;
  if (evidenceMode === 'runtime_merged' && runtimeSpanCount > 0) {
    runtimePillClass = 'is-live';
    runtimePillText = `⚡ 实时捕获 · ${String(runtimeSpanCount)} spans`;
  } else if (evidenceMode === 'runtime_merged') {
    runtimePillClass = 'is-online';
    runtimePillText = '● 实时在线 · 等待新对话';
  } else if (evidenceMode === 'imported') {
    runtimePillClass = 'is-imported';
    runtimePillText = `⬆ 本地导入 · ${String(runtimeSpanCount)} spans`;
  }

  const observedBootMode = detectObservedBootMode(findChain(bundle, 'boot'));

  return (
    <div className="sd-shell">
      <header className="sd-header">
        <div className="sd-brand">
          <span className="sd-logo">JB</span>
          <span className="sd-brand-title">JimuBots 调用栈分层文档</span>
          <span className="sd-brand-ver sd-mono">{versionText}</span>
        </div>

        <nav className="sd-tabs" aria-label="调用栈视图切换">
          <button
            type="button"
            className={activeTab === 'boot' ? 'sd-tab is-active' : 'sd-tab'}
            onClick={() => {
              setActiveTab('boot');
              setStepFilter('all');
            }}
          >
            启动链路（Rust 壳 → Main → 就绪）
          </button>
          <button
            type="button"
            className={activeTab === 'turn' ? 'sd-tab is-active' : 'sd-tab'}
            onClick={() => setActiveTab('turn')}
          >
            一轮对话链路（入站 → 四关口 → 回复）
          </button>
          <button
            type="button"
            className={activeTab === 'review' ? 'sd-tab is-active' : 'sd-tab'}
            onClick={() => setActiveTab('review')}
          >
            全函数监控架构评审
          </button>
        </nav>

        <div className="sd-header-actions">
          {!isOfflineFile && (
            <input
              type="password"
              className="sd-token-input"
              placeholder="可选 Bearer 令牌"
              aria-label="可选访问令牌"
              value={authToken}
              onChange={(ev) => setAuthToken(ev.target.value)}
            />
          )}
          <button
            type="button"
            className="sd-btn"
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? '☀ 浅色' : '☾ 暗色'}
          </button>
        </div>
      </header>

      <section className="sd-runtime-bar" aria-label="实时会话与变量摘要栏">
        <div className="sd-runtime-left">
          <span className={`sd-ev-badge ${runtimePillClass}`}>{runtimePillText}</span>

          {sessions.length > 0 && (
            <select
              className="sd-select sd-mono"
              aria-label="选择实时捕获会话"
              value={selectedSessionId}
              onChange={(ev) => handleSessionChange(ev.target.value)}
            >
              {sessions.map((sess) => (
                <option key={sess.sessionId} value={sess.sessionId}>
                  {sess.sessionId} · {sess.spanCount} spans · {sess.stepCount} 步
                </option>
              ))}
            </select>
          )}

          {runtimeSummary.variables.length > 0 && (
            <div className="sd-live-summary" aria-label="实时捕获关键变量">
              {runtimeSummary.variables.map((item) => (
                <span key={item.key} className="sd-summary-chip sd-mono">
                  <span className="sd-var-k">{item.key}</span>
                  <span className="sd-var-v">={item.value}</span>
                </span>
              ))}
            </div>
          )}

          {compactNotice.length > 0 && (
            <span className="sd-banner-reason">{compactNotice}</span>
          )}

          {evidenceMode === 'imported' && (
            <span className="sd-warn-pill">⚠ 本地导入数据未经服务端脱敏</span>
          )}
        </div>

        <div className="sd-runtime-right">
          {!isOfflineFile && activeTab !== 'review' && (
            <button
              type="button"
              className="sd-btn sd-btn-primary"
              disabled={loadingLive}
              onClick={() => void refreshLive(activeTab)}
            >
              {loadingLive ? '同步中…' : '⟳ 刷新实时'}
            </button>
          )}

          <button
            type="button"
            className="sd-btn"
            onClick={() => setImportOpen((cur) => !cur)}
          >
            ⬆ 导入 JSON
          </button>

          {evidenceMode === 'imported' && (
            <button type="button" className="sd-btn" onClick={handleResetToStatic}>
              恢复快照
            </button>
          )}
        </div>
      </section>

      {importOpen && (
        <section className="sd-import-drawer" aria-label="本地导入 JSON 快照">
          <div className="sd-card-top">
            <strong>本地导入 StackDoc JSON（≤ 5 MiB，仅浏览器本地解析，绝不上传服务端）</strong>
            <input type="file" accept=".json,application/json" onChange={handleImportFileChange} />
          </div>
          <textarea
            className="sd-import-textarea sd-mono"
            placeholder="或直接粘贴包含 schemaVersion: 1 的 StackDocBundle JSON…"
            value={importText}
            onChange={(ev) => setImportText(ev.target.value)}
          />
          {importError.length > 0 && <div className="sd-warn-pill">{importError}</div>}
          <div className="sd-toolbar-group">
            <button
              type="button"
              className="sd-btn sd-btn-primary"
              onClick={() => handleImportSubmit(importText)}
            >
              解析并本地渲染
            </button>
            <button type="button" className="sd-btn" onClick={() => setImportOpen(false)}>
              取消
            </button>
          </div>
        </section>
      )}

      {activeTab !== 'review' && (
        <section className="sd-toolbar" aria-label="层级展开与搜索工具栏">
          <div className="sd-toolbar-group">
            <button
              type="button"
              className={expandDepth === 1 && overrides.size === 0 ? 'sd-pill is-active' : 'sd-pill'}
              onClick={() => handleApplyDepth(1)}
            >
              展开 1 层
            </button>
            <button
              type="button"
              className={expandDepth === 2 && overrides.size === 0 ? 'sd-pill is-active' : 'sd-pill'}
              onClick={() => handleApplyDepth(2)}
            >
              展开 2 层
            </button>
            <button
              type="button"
              className={expandDepth === 3 && overrides.size === 0 ? 'sd-pill is-active' : 'sd-pill'}
              onClick={() => handleApplyDepth(3)}
            >
              展开 3 层
            </button>
            <button
              type="button"
              className={expandDepth === Number.POSITIVE_INFINITY && overrides.size === 0 ? 'sd-pill is-active' : 'sd-pill'}
              onClick={() => handleApplyDepth(Number.POSITIVE_INFINITY)}
            >
              全部展开
            </button>
            <button
              type="button"
              className={expandDepth === 0 && overrides.size === 0 ? 'sd-pill is-active' : 'sd-pill'}
              onClick={() => handleApplyDepth(0)}
            >
              全部折叠
            </button>
          </div>

          <div className="sd-toolbar-group">
            <input
              ref={searchInputRef}
              type="search"
              className="sd-search"
              placeholder="搜索 symbol / file / doc / paramKey (/)"
              value={searchQuery}
              onChange={(ev) => setSearchQuery(ev.target.value)}
            />
          </div>
        </section>
      )}

      {activeTab === 'boot' && (
        <section className="sd-substrip">
          <div className="sd-branch-group">
            <span className="sd-banner-reason">Rust 壳 spawn_backend 双分支：</span>
            <span className={observedBootMode === 'Binary' ? 'sd-branch-chip is-active' : 'sd-branch-chip'}>
              Binary：jimubots-server serve --data &lt;dir&gt; --port &lt;port&gt;
            </span>
            <span className={observedBootMode === 'DevBun' ? 'sd-branch-chip is-active' : 'sd-branch-chip'}>
              DevBun：bun src/Main.ts serve --data &lt;dir&gt; --port &lt;port&gt;
            </span>
          </div>
          <span className="sd-kbd-hint">快捷键：j/k 移动 · ←/→ 折叠展开 · / 搜索 · e 展开子树</span>
        </section>
      )}

      {activeTab === 'turn' && (
        <section className="sd-substrip">
          <div className="sd-branch-group">
            <span className="sd-banner-reason">推理步分段：</span>
            <button
              type="button"
              className={stepFilter === 'all' ? 'sd-pill is-active' : 'sd-pill'}
              onClick={() => setStepFilter('all')}
            >
              全部步骤
            </button>
            {stepTags.map((tag) => (
              <button
                key={tag}
                type="button"
                className={stepFilter === tag ? 'sd-pill is-active sd-mono' : 'sd-pill sd-mono'}
                onClick={() => setStepFilter(tag)}
              >
                {tag}
              </button>
            ))}
            {stepTags.length === 0 && (
              <span className="sd-banner-reason">（捕获真实对话后自动按 step#0 / step#1 分段展开）</span>
            )}
          </div>
          <span className="sd-kbd-hint">快捷键：j/k 移动 · ←/→ 折叠展开 · / 搜索 · e 展开子树</span>
        </section>
      )}

      <main className="sd-main">
        {activeTab === 'review' && bundle !== null && (
          <archReviewMod.ArchReviewTab meta={bundle.meta} />
        )}

        {activeTab !== 'review' && visibleRows.length > 0 && (
          <div className="sd-list" role="tree" aria-label="分层调用栈文档清单">
            {visibleRows.map((row) => (
              <frameCardMod.StackFrameCard
                key={row.node.id}
                row={row}
                isSelected={selectedNodeId === row.node.id}
                copiedAnchorId={copiedAnchorId}
                onSelect={setSelectedNodeId}
                onToggleExpand={handleToggleExpand}
                onCopySource={handleCopySource}
              />
            ))}
          </div>
        )}

        {activeTab !== 'review' && visibleRows.length === 0 && (
          <div className="sd-empty">
            当前搜索条件下没有匹配的调用栈帧，请清空关键词重试。
          </div>
        )}
      </main>
    </div>
  );
}
