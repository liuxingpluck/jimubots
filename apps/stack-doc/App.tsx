/**
 * JimuBots #266 / #351 / #366 调用栈分层文档主应用（apps/stack-doc/App.tsx）：
 * 1. 组合单行顶栏（StackDocTopBar）、分层调用栈清单（StackFrameCard）、宽幅变量检视抽屉与导入回放弹窗；
 * 2. 默认全量展开（点击卡片或箭头随时展开/收起），点任意卡片高亮并弹出右侧宽幅变量检视面板（1:1 原变量名 + VS Code 跳转）；
 * 3. 兼容 `file://` 静默离线快照、一键 JSON 导出/导入回放与 `j`/`k`/`←`/`→`/`/`/`e`/`Esc` 快捷键。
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
import * as importModalMod from './SnapshotImportModal.tsx';
import * as stackDocApi from './StackDocApi.ts';
import * as stackDocFilter from './StackDocFilter.ts';
import * as snapshotMod from './StackDocSnapshot.ts';
import type { StackDocActiveTab } from './StackDocTopBar.tsx';
import * as topBarMod from './StackDocTopBar.tsx';
import * as stackDocView from './StackDocView.ts';
import * as frameCardMod from './StackFrameCard.tsx';
import * as inspectorMod from './VariableInspectorDrawer.tsx';

/** 默认全局展开深度（全量展开，由卡片点击控制局部折叠）。 */
const DEFAULT_EXPAND_DEPTH = 99;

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
 * 渲染 JimuBots #266 / #351 / #366 调用栈分层文档应用。
 * @returns 根 React 元素。
 */
export function App(): React.ReactElement {
  const staticInitial = React.useMemo(() => stackDocApi.readEmbeddedStaticBundle(), []);
  const isOfflineFile = React.useMemo(() => stackDocApi.isFileProtocol(), []);
  const isLoopback = React.useMemo(() => stackDocApi.isLoopbackHost(), []);
  const [bundle, setBundle] = React.useState<StackDocBundle | null>(staticInitial);
  const [activeTab, setActiveTab] = React.useState<StackDocActiveTab>('boot');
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

  //M 树视图展开覆盖、执行态剪枝、搜索与右侧检视状态（对话链路默认仅看本轮走过的）
  const [executedOnlyOnTurn, setExecutedOnlyOnTurn] = React.useState<boolean>(true);
  const [overrides, setOverrides] = React.useState<Map<string, boolean>>(() => new Map());
  const [searchQuery, setSearchQuery] = React.useState<string>('');
  const [selectedNodeId, setSelectedNodeId] = React.useState<string>('');
  const [copiedSourceId, setCopiedSourceId] = React.useState<string>('');

  //M 设置弹层、快照导入弹窗与导出反馈状态
  const [settingsOpen, setSettingsOpen] = React.useState<boolean>(false);
  const [importOpen, setImportOpen] = React.useState<boolean>(false);
  const [importText, setImportText] = React.useState<string>('');
  const [importError, setImportError] = React.useState<string>('');
  const [importedSourceLabel, setImportedSourceLabel] = React.useState<string>('');
  const [exportedFlash, setExportedFlash] = React.useState<boolean>(false);

  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const sourceRootInputRef = React.useRef<HTMLInputElement | null>(null);
  const settingsMenuRef = React.useRef<HTMLDivElement | null>(null);

  const isImported = bundle?.evidenceMode === 'imported';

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
    async (targetTab: StackDocActiveTab, turnIdOverride?: string): Promise<void> => {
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
    if (isImported) return;

    void refreshLive(activeTab);
  }, [activeTab, refreshLive, isImported]);

  const activeChain: StackDocChain | undefined = React.useMemo(() => {
    if (activeTab === 'review') return undefined;

    return findChain(bundle, activeTab);
  }, [bundle, activeTab]);

  const hasActiveChainRuntimeSpans = React.useMemo(
    () => stackDocFilter.hasChainRuntimeSpans(activeChain),
    [activeChain],
  );

  const visibleRows = React.useMemo(() => {
    if (activeChain === undefined) return [];

    return stackDocFilter.computeFilteredVisibleRows({
      chain: activeChain,
      filter: {
        expandDepth: DEFAULT_EXPAND_DEPTH,
        overrides,
        searchQuery,
        stepFilter: 'all',
      },
      executedOnly: activeTab === 'turn' && executedOnlyOnTurn,
    });
  }, [activeChain, activeTab, executedOnlyOnTurn, overrides, searchQuery]);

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

  const handleChainChange = (nextTab: StackDocActiveTab): void => {
    setActiveTab(nextTab);
    setSelectedNodeId('');
  };

  const handleInspectPluginInChain = React.useCallback(
    (pluginName: string, chainId: StackDocChainId): void => {
      const targetChain = findChain(bundle, chainId);
      const pluginFilter = `src/plugins/${pluginName}/`;
      if (chainId === 'turn' && targetChain !== undefined) {
        const hasRuntimeHit = targetChain.nodes.some((node) => {
          const normFile = node.file.replaceAll('\\', '/');
          const matches = normFile.includes(pluginFilter) || node.anchorId.includes(`/${pluginName}/`);
          return matches && stackDocFilter.isExecutedRuntimeNode(node);
        });
        if (!hasRuntimeHit) {
          setExecutedOnlyOnTurn(false);
        }
      }
      setSearchQuery(pluginFilter);
      setSelectedNodeId('');
      setActiveTab(chainId);
    },
    [bundle],
  );

  const handleTurnSelectChange = (nextTurnId: string): void => {
    setSelectedTurnId(nextTurnId);
    setSelectedNodeId('');
    void refreshLive('turn', nextTurnId);
  };

  const handleExportSnapshot = (): void => {
    if (bundle === null) return;

    snapshotMod.downloadStackDocBundle({
      bundle,
      chain: activeTab,
      maskSecrets,
    });
    setExportedFlash(true);
    window.setTimeout(() => {
      setExportedFlash(false);
    }, 1600);
  };

  const handleImportSubmit = (rawText: string, sourceLabel: string): void => {
    const parsed = stackDocView.parseImportedStackDocJson(rawText);
    if (!parsed.ok) {
      setImportError(parsed.message);
      return;
    }
    const nextTab = snapshotMod.detectImportedPreferredTab(parsed.bundle, activeTab);
    setImportError('');
    setImportText('');
    setImportedSourceLabel(sourceLabel);
    setBundle(parsed.bundle);
    if (parsed.bundle.bootSummary !== undefined) {
      setBootSummary(parsed.bundle.bootSummary);
    }
    setActiveTab(nextTab);
    setSelectedNodeId('');
    setOverrides(new Map());
    setImportOpen(false);
    setSettingsOpen(false);
  };

  const handleReturnToLive = (): void => {
    setImportedSourceLabel('');
    setImportOpen(false);
    setImportError('');
    setSettingsOpen(false);
    setSelectedNodeId('');
    setOverrides(new Map());
    setBundle(staticInitial);
    setBootSummary(staticInitial?.bootSummary ?? null);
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
      <topBarMod.StackDocTopBar
        activeTab={activeTab}
        hasTurnRuntimeSpans={activeTab === 'turn' && hasActiveChainRuntimeSpans}
        executedOnlyOnTurn={executedOnlyOnTurn}
        isImported={isImported}
        isOfflineFile={isOfflineFile}
        hasBundle={bundle !== null}
        loadingLive={loadingLive}
        maskSecrets={maskSecrets}
        theme={theme}
        versionText={versionText}
        bootSummary={bootSummary}
        turns={turns}
        selectedTurnId={selectedTurnId}
        importedSourceLabel={importedSourceLabel}
        searchQuery={searchQuery}
        exportedFlash={exportedFlash}
        importOpen={importOpen}
        settingsOpen={settingsOpen}
        serverSourceRoot={serverSourceRoot}
        customSourceRoot={customSourceRoot}
        authToken={authToken}
        searchInputRef={searchInputRef}
        sourceRootInputRef={sourceRootInputRef}
        settingsMenuRef={settingsMenuRef}
        onSelectTab={handleChainChange}
        onSelectTurn={handleTurnSelectChange}
        onToggleExecutedOnlyOnTurn={() => setExecutedOnlyOnTurn((cur) => !cur)}
        onReturnToLive={handleReturnToLive}
        onChangeSearch={setSearchQuery}
        onRefreshLive={() => void refreshLive(activeTab)}
        onExportSnapshot={handleExportSnapshot}
        onOpenImport={() => {
          setImportError('');
          setImportOpen(true);
          setSettingsOpen(false);
        }}
        onToggleMaskSecrets={() => setMaskSecrets((cur) => !cur)}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
        onToggleSettings={() => setSettingsOpen((cur) => !cur)}
        onChangeSourceRoot={handleSaveCustomSourceRoot}
        onChangeAuthToken={setAuthToken}
      />

      {importOpen && (
        <importModalMod.SnapshotImportModal
          importText={importText}
          importError={importError}
          onChangeText={setImportText}
          onSubmitJson={handleImportSubmit}
          onError={setImportError}
          onClose={() => setImportOpen(false)}
        />
      )}

      <main className={inspectorOpen ? 'sd-main has-inspector' : 'sd-main'}>
        {activeTab === 'review' && bundle !== null && (
          <archReviewMod.ArchReviewTab
            bundle={bundle}
            onInspectPluginInChain={handleInspectPluginInChain}
          />
        )}

        {activeTab !== 'review' && visibleRows.length > 0 && (
          <div className="sd-list" role="tree" aria-label="分层调用栈文档清单">
            {visibleRows.map((row) => (
              <frameCardMod.StackFrameCard
                key={row.node.id}
                row={row}
                hasRuntimeSpans={hasActiveChainRuntimeSpans}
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
          hasRuntimeSpans={hasActiveChainRuntimeSpans}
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
