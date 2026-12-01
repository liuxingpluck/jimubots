/**
 * JimuBots #266 / #351 调用栈分层文档主应用（apps/stack-doc/App.tsx）：
 * 1. 极简单行顶栏（~48px）：左侧 JB + 链路下拉（启动链路/对话链路/架构评审）+ 上下文记录下拉（本次启动 / 单句用户原话）；
 *    右侧 展开层级下拉 + 搜索框 + 刷新 + 浅/深色切换 + `⋯` 设置弹层（内置本机源码路径、Bearer 令牌与 JSON 导入）；
 * 2. 点击任意卡片高亮并弹出右侧浮动变量检视面板（真实进入前 → 离开后变量对照 + 一键在 VS Code 打开）；
 * 3. 兼容 `file://` 静默离线快照、本地 JSON 导入与 `j`/`k`/`←`/`→`/`/`/`e`/`Esc` 快捷键。
 */
import * as React from 'react';
import type {
  StackDocBootSummary,
  StackDocBundle,
  StackDocChain,
  StackDocChainId,
  StackDocNode,
  StackDocTurnSummary,
} from '../../src/types/StackDoc.ts';
import * as archReviewMod from './ArchReviewTab.tsx';
import * as stackDocApi from './StackDocApi.ts';
import * as stackDocView from './StackDocView.ts';
import * as frameCardMod from './StackFrameCard.tsx';
import * as inspectorMod from './VariableInspectorDrawer.tsx';

/** 顶层视图枚举。 */
type ActiveTabId = 'boot' | 'turn' | 'review';

/** `localStorage` 持久化本机源码根路径键名。 */
const SOURCE_ROOT_STORAGE_KEY = 'jimu_stackdoc_source_root';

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
 * 安全读取 `localStorage` 中的自定义本机源码根路径。
 * @returns 本地保存的路径字符串；不可用时为空串。
 */
function readStoredSourceRoot(): string {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return '';

    return (window.localStorage.getItem(SOURCE_ROOT_STORAGE_KEY) ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 渲染 JimuBots #266 / #351 调用栈分层文档应用。
 * @returns 根 React 元素。
 */
export function App(): React.ReactElement {
  const staticInitial = React.useMemo(() => stackDocApi.readEmbeddedStaticBundle(), []);
  const isOfflineFile = React.useMemo(() => stackDocApi.isFileProtocol(), []);
  const isLoopback = React.useMemo(() => stackDocApi.isLoopbackHost(), []);
  const [bundle, setBundle] = React.useState<StackDocBundle | null>(staticInitial);
  const [activeTab, setActiveTab] = React.useState<ActiveTabId>('boot');
  const [theme, setTheme] = React.useState<'dark' | 'light'>('dark');
  const [authToken, setAuthToken] = React.useState<string>('');
  const [loadingLive, setLoadingLive] = React.useState<boolean>(false);
  const [maskSecrets, setMaskSecrets] = React.useState<boolean>(false);

  //M 本机源码路径（服务端自动探测 + 本地手动配置覆盖）
  const [serverSourceRoot, setServerSourceRoot] = React.useState<string>(staticInitial?.sourceRoot ?? '');
  const [customSourceRoot, setCustomSourceRoot] = React.useState<string>(() => readStoredSourceRoot());

  //M 上下文记录状态（启动摘要 & 单轮用户原话列表）
  const [bootSummary, setBootSummary] = React.useState<StackDocBootSummary | null>(staticInitial?.bootSummary ?? null);
  const [turns, setTurns] = React.useState<readonly StackDocTurnSummary[]>([]);
  const [selectedTurnId, setSelectedTurnId] = React.useState<string>('');

  //M 树视图展开、搜索与右侧检视状态（默认全部展开，点任意带子节点的卡片也可直接展开/收起）
  const [expandDepth, setExpandDepth] = React.useState<number>(99);
  const [overrides, setOverrides] = React.useState<Map<string, boolean>>(() => new Map());
  const [searchQuery, setSearchQuery] = React.useState<string>('');
  const [selectedNodeId, setSelectedNodeId] = React.useState<string>('');
  const [copiedSourceId, setCopiedSourceId] = React.useState<string>('');

  //M 设置弹层与本地 JSON 导入弹窗状态
  const [settingsOpen, setSettingsOpen] = React.useState<boolean>(false);
  const [importOpen, setImportOpen] = React.useState<boolean>(false);
  const [importText, setImportText] = React.useState<string>('');
  const [importError, setImportError] = React.useState<string>('');

  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const sourceRootInputRef = React.useRef<HTMLInputElement | null>(null);
  const settingsMenuRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  React.useEffect(() => {
    if (!settingsOpen) return;

    const handleClickOutside = (ev: MouseEvent): void => {
      if (settingsMenuRef.current !== null && !settingsMenuRef.current.contains(ev.target as Node)) {
        setSettingsOpen(false);
      }
    };
    window.addEventListener('mousedown', handleClickOutside);
    return () => window.removeEventListener('mousedown', handleClickOutside);
  }, [settingsOpen]);

  const handleSaveCustomSourceRoot = (nextVal: string): void => {
    setCustomSourceRoot(nextVal);
    try {
      if (typeof window !== 'undefined' && window.localStorage !== undefined) {
        const trimmed = nextVal.trim();
        if (trimmed.length > 0) {
          window.localStorage.setItem(SOURCE_ROOT_STORAGE_KEY, trimmed);
        } else {
          window.localStorage.removeItem(SOURCE_ROOT_STORAGE_KEY);
        }
      }
    } catch {
      //G 忽略受限环境存储异常。
    }
  };

  const refreshLive = React.useCallback(
    async (targetTab: ActiveTabId, turnIdOverride?: string): Promise<void> => {
      if (targetTab === 'review' || isOfflineFile) return;

      setLoadingLive(true);
      const [sessRes, manifestRes] = await Promise.all([
        stackDocApi.fetchLiveSessions(authToken),
        stackDocApi.fetchManifestSourceRoot(authToken),
      ]);
      if (manifestRes.sourceRoot.length > 0) {
        setServerSourceRoot(manifestRes.sourceRoot);
      }
      if (sessRes.bootSummary !== null) {
        setBootSummary(sessRes.bootSummary);
      }
      setTurns(sessRes.turns);

      let effectiveTurnId = turnIdOverride ?? selectedTurnId;
      if (targetTab === 'turn') {
        const exists = sessRes.turns.some((item) => item.turnId === effectiveTurnId);
        if (!exists) {
          effectiveTurnId = sessRes.turns[0]?.turnId ?? '';
          setSelectedTurnId(effectiveTurnId);
        }
      }

      const liveRes = await stackDocApi.fetchLiveStackDoc({
        chainId: targetTab,
        sessionId: '',
        turnId: targetTab === 'turn' ? effectiveTurnId : '',
        authToken,
        revealSecrets: isLoopback,
      });
      setLoadingLive(false);

      if (liveRes.ok && liveRes.bundle !== undefined) {
        setBundle(liveRes.bundle);
        if (liveRes.bundle.sourceRoot !== undefined && liveRes.bundle.sourceRoot.length > 0) {
          setServerSourceRoot(liveRes.bundle.sourceRoot);
        }
        if (liveRes.bundle.bootSummary !== undefined) {
          setBootSummary(liveRes.bundle.bootSummary);
        }
      }
    },
    [authToken, isLoopback, isOfflineFile, selectedTurnId],
  );

  React.useEffect(() => {
    if (bundle?.evidenceMode === 'imported') return;

    void refreshLive(activeTab);
  }, [activeTab, refreshLive, bundle?.evidenceMode]);

  const activeChain: StackDocChain | undefined = React.useMemo(() => {
    if (activeTab === 'review') return undefined;

    return findChain(bundle, activeTab);
  }, [bundle, activeTab]);

  const visibleRows = React.useMemo(() => {
    if (activeChain === undefined) return [];

    return stackDocView.computeVisibleRows({
      chain: activeChain,
      filter: {
        expandDepth,
        overrides,
        searchQuery,
        stepFilter: 'all',
      },
    });
  }, [activeChain, expandDepth, overrides, searchQuery]);

  const selectedNode: StackDocNode | undefined = React.useMemo(() => {
    if (activeChain === undefined || selectedNodeId.length === 0) return undefined;

    return activeChain.nodes.find((n) => n.id === selectedNodeId);
  }, [activeChain, selectedNodeId]);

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
    setCopiedSourceId(node.id);
    window.setTimeout(() => {
      setCopiedSourceId((cur) => (cur === node.id ? '' : cur));
    }, 1400);
  }, []);

  //M 键盘快捷导航（Esc 关闭右侧检视与弹层；j/k 上下移动；←/→ 折叠展开；/ 聚焦搜索；e 展开子树）
  React.useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (importOpen) {
          setImportOpen(false);
          return;
        }
        if (selectedNodeId.length > 0) {
          setSelectedNodeId('');
        }
        return;
      }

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
  }, [activeTab, visibleRows, selectedNodeId, settingsOpen, importOpen, handleExpandSubtree]);

  const handleDepthSelectChange = (rawVal: string): void => {
    if (rawVal === 'all') {
      setExpandDepth(Number.POSITIVE_INFINITY);
    } else {
      setExpandDepth(Number(rawVal));
    }
    setOverrides(new Map());
  };

  const depthSelectValue = expandDepth === Number.POSITIVE_INFINITY ? 'all' : String(expandDepth);

  const handleChainChange = (nextTab: ActiveTabId): void => {
    setActiveTab(nextTab);
    setSelectedNodeId('');
  };

  const handleTurnSelectChange = (nextTurnId: string): void => {
    setSelectedTurnId(nextTurnId);
    setSelectedNodeId('');
    void refreshLive('turn', nextTurnId);
  };

  const handleImportSubmit = (rawText: string): void => {
    const parsed = stackDocView.parseImportedStackDocJson(rawText);
    if (!parsed.ok) {
      setImportError(parsed.message);
      return;
    }
    setImportError('');
    setBundle(parsed.bundle);
    setImportOpen(false);
    setSettingsOpen(false);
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
    setImportOpen(false);
    setImportError('');
    setSettingsOpen(false);
  };

  const handleOpenSourceRootSettings = (): void => {
    setSettingsOpen(true);
    window.setTimeout(() => {
      sourceRootInputRef.current?.focus();
    }, 40);
  };

  const effectiveSourceRoot = customSourceRoot.trim().length > 0
    ? customSourceRoot.trim()
    : serverSourceRoot;
  const versionText = bundle !== null ? `v${bundle.meta.appVersion} @ ${bundle.meta.gitCommit}` : '未加载';
  const inspectorOpen = activeTab !== 'review' && selectedNode !== undefined;

  return (
    <div className="sd-shell">
      <header className="sd-topbar" aria-label="调用栈顶部工具栏">
        <div className="sd-topbar-left">
          <span className="sd-logo" title={`JimuBots 调用栈文档 · ${versionText}`}>积木</span>

          <select
            className="sd-select sd-select-chain"
            aria-label="选择调用链路视图"
            value={activeTab}
            onChange={(ev) => handleChainChange(ev.target.value as ActiveTabId)}
          >
            <option value="boot">启动链路</option>
            <option value="turn">对话链路</option>
            <option value="review">架构评审</option>
          </select>

          {activeTab === 'boot' && (
            <select
              className="sd-select sd-select-context"
              aria-label="启动记录上下文"
              value="current"
              onChange={() => undefined}
            >
              <option value="current">
                {stackDocView.formatBootOptionLabel(bootSummary)}
              </option>
            </select>
          )}

          {activeTab === 'turn' && (
            <select
              className="sd-select sd-select-context"
              aria-label="选择对话轮次"
              value={selectedTurnId}
              onChange={(ev) => handleTurnSelectChange(ev.target.value)}
            >
              {turns.length === 0 && (
                <option value="">暂无捕获对话（发送 #调试 可触发全链路采集）</option>
              )}
              {turns.map((turn) => (
                <option key={turn.turnId} value={turn.turnId}>
                  {stackDocView.formatTurnOptionLabel(turn)}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="sd-topbar-right">
          {activeTab !== 'review' && (
            <>
              <select
                className="sd-select sd-select-depth"
                aria-label="选择默认展开层级"
                value={depthSelectValue}
                onChange={(ev) => handleDepthSelectChange(ev.target.value)}
              >
                <option value="1">展开 1 层</option>
                <option value="2">展开 2 层</option>
                <option value="3">展开 3 层</option>
                <option value="all">全部展开</option>
                <option value="0">全部折叠</option>
              </select>

              <input
                ref={searchInputRef}
                type="search"
                className="sd-search"
                placeholder="搜索函数 / 文件 / 变量"
                aria-label="搜索调用栈节点"
                value={searchQuery}
                onChange={(ev) => setSearchQuery(ev.target.value)}
              />
            </>
          )}

          {!isOfflineFile && activeTab !== 'review' && (
            <button
              type="button"
              className="sd-btn"
              disabled={loadingLive}
              title="刷新实时捕获数据"
              onClick={() => void refreshLive(activeTab)}
            >
              {loadingLive ? '同步中…' : '⟳ 刷新'}
            </button>
          )}

          {activeTab !== 'review' && (
            <button
              type="button"
              className={maskSecrets ? 'sd-btn sd-btn-mask is-active' : 'sd-btn sd-btn-mask'}
              title={maskSecrets ? '当前已灰化密钥，点击恢复本机明文显示' : '一键灰化所有敏感密钥（适合截图或录屏演示）'}
              onClick={() => setMaskSecrets((cur) => !cur)}
            >
              {maskSecrets ? '👁 显示明文' : '🙈 灰化密钥'}
            </button>
          )}

          <button
            type="button"
            className="sd-btn sd-btn-icon"
            title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? '☀ 浅色' : '☾ 深色'}
          </button>

          <div className="sd-settings-wrap" ref={settingsMenuRef}>
            <button
              type="button"
              className={settingsOpen ? 'sd-btn sd-btn-more is-active' : 'sd-btn sd-btn-more'}
              aria-label="更多设置"
              aria-expanded={settingsOpen}
              title="更多设置"
              onClick={() => setSettingsOpen((cur) => !cur)}
            >
              ⋯
            </button>

            {settingsOpen && (
              <div className="sd-popover" role="dialog" aria-label="调用栈设置">
                <div className="sd-popover-head">
                  <span className="sd-popover-title">设置</span>
                  <span className="sd-popover-ver sd-mono">{versionText}</span>
                </div>

                <label className="sd-popover-field">
                  <span>本机源码根目录（VS Code 跳转）</span>
                  <input
                    ref={sourceRootInputRef}
                    type="text"
                    className="sd-popover-input sd-mono"
                    placeholder={serverSourceRoot || '例如 C:/workspace/jimubots'}
                    value={customSourceRoot}
                    onChange={(ev) => handleSaveCustomSourceRoot(ev.target.value)}
                  />
                </label>

                {!isOfflineFile && (
                  <label className="sd-popover-field">
                    <span>可选 Bearer 令牌</span>
                    <input
                      type="password"
                      className="sd-popover-input"
                      placeholder="远端访问时填写管理员令牌"
                      value={authToken}
                      onChange={(ev) => setAuthToken(ev.target.value)}
                    />
                  </label>
                )}

                <div className="sd-popover-actions">
                  <button
                    type="button"
                    className="sd-btn"
                    onClick={() => {
                      setImportOpen(true);
                      setSettingsOpen(false);
                    }}
                  >
                    ⬆ 导入 JSON
                  </button>
                  {bundle?.evidenceMode === 'imported' && (
                    <button type="button" className="sd-btn" onClick={handleResetToStatic}>
                      恢复快照
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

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

      <main className={inspectorOpen ? 'sd-main has-inspector' : 'sd-main'}>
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
                onSelect={setSelectedNodeId}
                onToggleExpand={handleToggleExpand}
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

      {inspectorOpen && selectedNode !== undefined && (
        <inspectorMod.VariableInspectorDrawer
          node={selectedNode}
          sourceRoot={effectiveSourceRoot}
          copiedSource={copiedSourceId === selectedNode.id}
          maskSecrets={maskSecrets}
          onToggleMaskSecrets={() => setMaskSecrets((cur) => !cur)}
          onCopySource={handleCopySource}
          onOpenSettings={handleOpenSourceRootSettings}
          onClose={() => setSelectedNodeId('')}
        />
      )}
    </div>
  );
}
