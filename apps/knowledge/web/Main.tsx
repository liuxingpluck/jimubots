/**
 * JimuBots v0.8 独立知识库主界面入口（Main.tsx）：
 * - 顶部极简单行统一搜索栏（#标签 胶囊 Token + 空格 AND 关键词检索 + 快捷新建 + 关系图谱切换 + 深浅主题 + JSON 导出）；
 * - 桌面端左/中/右可拖拽三栏（160..280px 导航标签栏 + 240..520px 单行快建与极简文档列表 + flex:1 宽敞编辑/画布区）；
 * - 支持 Markdown 编辑/预览分栏、`[[双链]]` 高亮直达、底部反向链接、3 秒防抖自动保存、枚举下拉标签 `#属性.值`；
 * - 无缝集成纯 SVG 交互画布教程引擎（CanvasEditor）与全库知识关系图谱（GraphView）；
 * - 完整适配 `<768px` 手机端单手交互与 401 Bearer 令牌鉴权登录弹窗。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as reactDomClient from 'react-dom/client';
import * as reactMarkdown from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as api from './Api.ts';
import * as canvasEditor from './CanvasEditor.tsx';
import * as deepLink from './DeepLink.ts';
import * as graphView from './GraphView.tsx';
import type * as types from './Types.ts';

/** Markdown 渲染组件别名。 */
const MarkdownRenderer = reactMarkdown.default;

/** GFM 扩展插件别名。 */
const gfmRemarkPlugin = remarkGfm.default;

/** 停手自动保存防抖延迟（3 秒）。 */
const AUTO_SAVE_DELAY_MS = 3000;

/** 左侧栏拖拽最小宽度（px）。 */
const LEFT_PANE_MIN = 160;

/** 左侧栏拖拽最大宽度（px）。 */
const LEFT_PANE_MAX = 280;

/** 中栏列表拖拽最小宽度（px）。 */
const MID_PANE_MIN = 240;

/** 中栏列表拖拽最大宽度（px）。 */
const MID_PANE_MAX = 520;

/** 左侧内置视角配置清单。 */
const NAV_SCOPE_ITEMS: ReadonlyArray<{
  readonly scope: types.KbNavScope;    /** 视角键名 */
  readonly label: string;              /** 中文标题 */
  readonly icon: string;               /** 前缀图标 */
}> = [
  { scope: 'all', label: '全部知识', icon: '📚' },
  { scope: 'markdown', label: '文档', icon: '📝' },
  { scope: 'canvas', label: '画布教程', icon: '🎨' },
  { scope: 'pinned', label: '置顶', icon: '📌' },
];

/** 自动保存轻量状态展示映射表（禁用 switch）。 */
const SAVE_STATUS_META: Readonly<
  Record<types.KbAutoSaveStatus, { readonly text: string; readonly cls: string }>
> = {
  idle: { text: '已同步', cls: 'kb-save-badge idle' },                   /** 无未落盘变更 */
  editing: { text: '3 秒后自动保存…', cls: 'kb-save-badge editing' },    /** 正在防抖等待 */
  saving: { text: '正在保存…', cls: 'kb-save-badge saving' },            /** 请求发送中 */
  saved: { text: '已自动保存', cls: 'kb-save-badge saved' },             /** 最近刚落盘成功 */
  error: { text: '自动保存失败', cls: 'kb-save-badge error' },           /** 保存出错 */
};

/** 正在编辑的本地草稿快照结构。 */
interface DocDraftState {
  readonly docId: string;                    /** 所属文档 ID */
  readonly title: string;                    /** 当前编辑标题 */
  readonly docType: types.KbDocType;         /** 当前文档类型 */
  readonly content: string;                  /** 当前 Markdown 正文 */
  readonly canvas: types.KbCanvasData;       /** 当前画布节点与连线数据 */
  readonly tags: readonly string[];          /** 当前标签列表 */
  readonly pinned: boolean;                  /** 当前置顶状态 */
  readonly knownUpdatedAt?: number;          /** 最近已知的服务端 updatedAt（供 PATCH 乐观锁防并发覆盖） */
}

/**
 * 钳制拖拽栏宽至合法区间。
 * @param val 原始宽度。
 * @param minVal 最小宽度。
 * @param maxVal 最大宽度。
 * @returns 合法像素宽度。
 */
function clampPaneWidth(val: number, minVal: number, maxVal: number): number {
  if (val < minVal) return minVal;
  if (val > maxVal) return maxVal;
  return val;
}

/**
 * 为文档记录规范化初始画布数据（缺失时提供清晰 3 步起手画布）。
 * @param doc 文档完整记录。
 * @returns 保证非空的画布数据结构。
 */
function ensureCanvasData(doc: types.KbDocRecord): types.KbCanvasData {
  if (doc.canvas !== undefined && doc.canvas !== null) {
    return {
      nodes: doc.canvas.nodes ?? [],
      edges: doc.canvas.edges ?? [],
      viewport: doc.canvas.viewport,
    };
  }
  return api.createDefaultCanvasData(doc.title);
}

/**
 * 提取服务端文档记录的数字 `updatedAt`（供 PATCH 乐观锁传入；非有限数字返回 undefined）。
 * @param rawUpdatedAt 文档记录中的 `updatedAt` 字段。
 * @returns 有限数值时间戳或 undefined。
 */
function resolveNumericUpdatedAt(rawUpdatedAt: number | string | undefined): number | undefined {
  if (typeof rawUpdatedAt === 'number' && Number.isFinite(rawUpdatedAt) && rawUpdatedAt >= 0) {
    return rawUpdatedAt;
  }
  return undefined;
}

/**
 * 将完整文档记录转换为本地可编辑草稿状态。
 * @param doc 后端返回的文档记录。
 * @returns 本地编辑草稿快照。
 */
function createDraftFromDoc(doc: types.KbDocRecord): DocDraftState {
  return {
    docId: doc.id,
    title: doc.title,
    docType: doc.docType,
    content: doc.content ?? '',
    canvas: ensureCanvasData(doc),
    tags: api.dedupeTags(doc.tags ?? []),
    pinned: doc.pinned === true,
    knownUpdatedAt: resolveNumericUpdatedAt(doc.updatedAt),
  };
}

/**
 * 判断 React Markdown 渲染时的外链或虚拟双链协议是否安全放行。
 * @param rawUrl Markdown 原始链接地址。
 * @returns 允许保留的链接 URL，非法协议返回空字符串。
 */
function transformMarkdownUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith(api.KB_WIKILINK_PREFIX)) return trimmed;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
  if (trimmed.startsWith('mailto:') || trimmed.startsWith('#') || trimmed.startsWith('./')) {
    return trimmed;
  }
  return '';
}

/**
 * 使用 `window.history.replaceState` 同步更新地址栏 `?doc=<id>`（保留其余查询参数与 hash 锚点）。
 * @param docId 目标文档 ID（传 null 表示移除 `doc` 参数）。
 */
function syncBrowserDocParam(docId: string | null): void {
  if (typeof window === 'undefined' || window.history === undefined) return;
  try {
    const nextUrl = deepLink.buildDocDeepLinkUrl({
      pathname: window.location.pathname,
      search: window.location.search,
      hash: window.location.hash,
      docId,
    });
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl === currentUrl) return;
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    return;
  }
}

/**
 * 独立知识库顶层主应用组件。
 * @returns 独立知识库完整 UI。
 */
function KnowledgeApp(): react.ReactElement {
  const [themeMode, setThemeMode] = react.useState<types.KbThemeMode>(() => api.loadThemeMode());
  const [isCompactViewport, setIsCompactViewport] = react.useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.innerWidth < 768;
  });

  //M 全局视图、三栏宽与移动端抽屉/单手详情状态。
  const [viewMode, setViewMode] = react.useState<types.KbViewMode>('workspace');
  const [leftPaneWidth, setLeftPaneWidth] = react.useState<number>(216);
  const [midPaneWidth, setMidPaneWidth] = react.useState<number>(308);
  const [mobileNavOpen, setMobileNavOpen] = react.useState<boolean>(false);
  const [mobileDetailOpen, setMobileDetailOpen] = react.useState<boolean>(false);

  //M 搜索与筛选状态（框内 #标签 胶囊严格 AND + 自由关键词空格 AND）。
  const [navScope, setNavScope] = react.useState<types.KbNavScope>('all');
  const [searchTagTokens, setSearchTagTokens] = react.useState<string[]>([]);
  const [searchInputText, setSearchInputText] = react.useState<string>('');
  const [tagSuggestOpen, setTagSuggestOpen] = react.useState<boolean>(false);
  const searchBoxRef = react.useRef<HTMLDivElement | null>(null);

  //M 服务端数据状态：健康信息、文档列表、标签云、当前详情与反向链接。
  const [healthInfo, setHealthInfo] = react.useState<types.KbHealthResponse | null>(null);
  const [docs, setDocs] = react.useState<readonly types.KbDocSummary[]>([]);
  const [tags, setTags] = react.useState<readonly types.KbTagCount[]>([]);
  const [docsLoading, setDocsLoading] = react.useState<boolean>(false);
  const [selectedDocId, setSelectedDocId] = react.useState<string | null>(null);
  const [detailLoading, setDetailLoading] = react.useState<boolean>(false);
  const [backlinks, setBacklinks] = react.useState<readonly types.KbDocLinkRef[]>([]);
  const [outgoingLinks, setOutgoingLinks] = react.useState<readonly types.KbResolvedLinkItem[]>([]);
  const [backlinkItems, setBacklinkItems] = react.useState<readonly types.KbResolvedLinkItem[]>([]);
  const [unresolvedTargets, setUnresolvedTargets] = react.useState<readonly types.KbUnresolvedLinkTarget[]>([]);
  const [graphRefreshNonce, setGraphRefreshNonce] = react.useState<number>(0);

  //M 中栏单行回车快建输入状态。
  const [quickCreateText, setQuickCreateText] = react.useState<string>('');
  const [quickCreating, setQuickCreating] = react.useState<boolean>(false);

  //M 右侧编辑器本地草稿、自动保存状态与 Markdown 布局。
  const [draft, setDraft] = react.useState<DocDraftState | null>(null);
  const [isDirty, setIsDirty] = react.useState<boolean>(false);
  const [saveStatus, setSaveStatus] = react.useState<types.KbAutoSaveStatus>('idle');
  const [markdownLayout, setMarkdownLayout] = react.useState<types.KbMarkdownLayout>('split');
  const [newFreeTagText, setNewFreeTagText] = react.useState<string>('');
  const [wikilinkPickerOpen, setWikilinkPickerOpen] = react.useState<boolean>(false);
  const textareaRef = react.useRef<HTMLTextAreaElement | null>(null);

  //M 鉴权弹窗与导出状态。
  const [authModalOpen, setAuthModalOpen] = react.useState<boolean>(false);
  const [tokenInput, setTokenInput] = react.useState<string>(() => api.getAuthToken());
  const [loginUsername, setLoginUsername] = react.useState<string>('');
  const [loginPassword, setLoginPassword] = react.useState<string>('');
  const [loginPending, setLoginPending] = react.useState<boolean>(false);
  const [loginError, setLoginError] = react.useState<string>('');
  const [advancedTokenOpen, setAdvancedTokenOpen] = react.useState<boolean>(false);
  const [exporting, setExporting] = react.useState<boolean>(false);

  //M 供防抖定时器和切文档前 flush 使用的最新引用，避免闭包读到旧草稿或因视口变化重拉全库。
  const draftRef = react.useRef<DocDraftState | null>(null);
  const dirtyRef = react.useRef<boolean>(false);
  const autoSaveTimerRef = react.useRef<number | null>(null);
  const isCompactViewportRef = react.useRef<boolean>(isCompactViewport);
  const startupInitRef = react.useRef<boolean>(false);

  react.useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  react.useEffect(() => {
    dirtyRef.current = isDirty;
  }, [isDirty]);

  //M 同步 HTML 根主题属性与浏览器状态栏主题色。
  react.useEffect(() => {
    document.documentElement.dataset['theme'] = themeMode;
    api.saveThemeMode(themeMode);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme !== null) {
      let colorHex = '#0d0f15';
      if (themeMode === 'light') {
        colorHex = '#f3f5fa';
      }
      metaTheme.setAttribute('content', colorHex);
    }
  }, [themeMode]);

  //M 监听 `<768px` 移动端断点切换，自动收敛 Markdown 分栏模式。
  react.useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 767px)');
    const handleResize = (): void => {
      const compact = mediaQuery.matches;
      isCompactViewportRef.current = compact;
      setIsCompactViewport(compact);
      if (compact) {
        setMarkdownLayout((prev) => {
          if (prev === 'split') return 'edit';
          return prev;
        });
      }
    };
    handleResize();
    mediaQuery.addEventListener('change', handleResize);
    return () => {
      mediaQuery.removeEventListener('change', handleResize);
    };
  }, []);

  //M 点击页面外部区域时关闭顶部标签快选浮层。
  react.useEffect(() => {
    const handleDocClick = (event: MouseEvent): void => {
      const boxEl = searchBoxRef.current;
      if (boxEl === null) return;
      if (!boxEl.contains(event.target as Node)) {
        setTagSuggestOpen(false);
      }
    };
    document.addEventListener('mousedown', handleDocClick);
    return () => {
      document.removeEventListener('mousedown', handleDocClick);
    };
  }, []);

  /**
   * 统一处理接口异常（401 自动拉起鉴权弹窗）。
   * @param err 捕获到的异常对象。
   * @param silent 是否静默跳过 toast 提示。
   */
  const handleApiFailure = react.useCallback((err: unknown, silent = false): void => {
    if (err instanceof api.KbApiError && err.isUnauthorized) {
      setTokenInput(api.getAuthToken());
      setLoginError('');
      setAuthModalOpen(true);
    }
    if (!silent) {
      void antd.message.error(api.getReadableError(err));
    }
  }, []);

  /**
   * 刷新健康状态、全库文档摘要列表与全库标签云。
   * @returns 加载成功后的文档摘要列表，失败返回 null。
   */
  const refreshOverview = react.useCallback(async (): Promise<readonly types.KbDocSummary[] | null> => {
    setDocsLoading(true);
    try {
      const [healthResp, docsResp, tagsResp] = await Promise.all([
        api.fetchHealth(),
        api.listDocs({ limit: 200 }),
        api.listTags(),
      ]);
      setHealthInfo(healthResp);
      setDocs(docsResp.docs);
      setTags(tagsResp.tags);
      return docsResp.docs;
    } catch (err: unknown) {
      handleApiFailure(err);
      return null;
    } finally {
      setDocsLoading(false);
    }
  }, [handleApiFailure]);

  /**
   * 清除当前挂起的 3 秒自动保存计时器。
   */
  const clearAutoSaveTimer = react.useCallback((): void => {
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
  }, []);

  /**
   * 将后端返回的最新文档记录同步回左侧文档摘要列表，避免整表抖动。
   * @param updatedDoc 最新保存后的文档记录。
   */
  const syncDocSummaryInList = react.useCallback((updatedDoc: types.KbDocRecord): void => {
    setDocs((prevDocs) => {
      const exists = prevDocs.some((item) => item.id === updatedDoc.id);
      const summaryPatch: types.KbDocSummary = {
        id: updatedDoc.id,
        title: updatedDoc.title,
        docType: updatedDoc.docType,
        tags: updatedDoc.tags,
        pinned: updatedDoc.pinned,
        status: updatedDoc.status,
        excerpt: updatedDoc.excerpt,
        summary: updatedDoc.summary,
        nodeCount: updatedDoc.canvas?.nodes.length ?? updatedDoc.nodeCount,
        edgeCount: updatedDoc.canvas?.edges.length ?? updatedDoc.edgeCount,
        updatedAt: updatedDoc.updatedAt,
        createdAt: updatedDoc.createdAt,
        meta: updatedDoc.meta,
      };
      if (!exists) return [summaryPatch, ...prevDocs];
      return prevDocs.map((item) => {
        if (item.id !== updatedDoc.id) return item;
        return summaryPatch;
      });
    });
  }, []);

  /**
   * 立即落盘当前脏草稿到后端 `PATCH ./api/kb/docs/:id`。
   * @param overrideDraft 可选指定要保存的草稿快照（默认读取最新 ref）。
   * @returns 保存成功返回 true。
   */
  const flushCurrentDraft = react.useCallback(
    async (overrideDraft?: DocDraftState): Promise<boolean> => {
      clearAutoSaveTimer();
      const targetDraft = overrideDraft ?? draftRef.current;
      if (targetDraft === null) return true;
      if (overrideDraft === undefined && !dirtyRef.current) return true;

      setSaveStatus('saving');
      try {
        let canvasPayload: types.KbCanvasData | undefined = undefined;
        if (api.isCanvasDocType(targetDraft.docType)) {
          canvasPayload = targetDraft.canvas;
        }
        const patchPayload: types.KbPatchDocInput = {
          title: targetDraft.title.trim() || '未命名知识',
          docType: targetDraft.docType,
          content: targetDraft.content,
          canvas: canvasPayload,
          tags: targetDraft.tags,
          pinned: targetDraft.pinned,
          expectedUpdatedAt: resolveNumericUpdatedAt(targetDraft.knownUpdatedAt),
        };
        const resp = await api.patchDoc(targetDraft.docId, patchPayload);
        syncDocSummaryInList(resp.doc);
        const latestUpdatedAt = resolveNumericUpdatedAt(resp.doc.updatedAt);
        const editedWhileSaving = draftRef.current !== null
          && draftRef.current.docId === targetDraft.docId
          && draftRef.current !== targetDraft;

        setDraft((prev) => {
          if (prev === null || prev.docId !== targetDraft.docId) return prev;
          const synced: DocDraftState = { ...prev, knownUpdatedAt: latestUpdatedAt };
          if (draftRef.current !== null && draftRef.current.docId === targetDraft.docId) {
            draftRef.current = synced;
          }
          return synced;
        });

        if (!editedWhileSaving) {
          dirtyRef.current = false;
          setIsDirty(false);
          setSaveStatus('saved');
        }
        setGraphRefreshNonce((n) => n + 1);
        //M 保存成功后静默刷新当前文档双向链接与全库标签云。
        api
          .fetchDocLinks(targetDraft.docId)
          .then((linksResp) => {
            if (draftRef.current !== null && draftRef.current.docId === targetDraft.docId) {
              setOutgoingLinks(linksResp.outgoing ?? []);
              setBacklinkItems(linksResp.backlinks ?? []);
              setUnresolvedTargets(linksResp.unresolvedTargets ?? []);
            }
          })
          .catch(() => undefined);
        api
          .listTags()
          .then((tagsResp) => setTags(tagsResp.tags))
          .catch(() => undefined);
        return true;
      } catch (err: unknown) {
        setSaveStatus('error');
        if (err instanceof api.KbApiError && err.isConflict) {
          if (draftRef.current !== null && draftRef.current.docId === targetDraft.docId) {
            dirtyRef.current = true;
            setIsDirty(true);
          }
          let conflictDetail = '服务端文档已被其他窗口或协作者修改，本次保存已拒绝覆盖，避免丢失新内容。';
          if (err.updatedAt !== undefined) {
            const latestTimeText = new Date(err.updatedAt).toLocaleString();
            conflictDetail = `${conflictDetail} 服务端最新时间：${latestTimeText}。`;
          }
          antd.Modal.confirm({
            title: '文档版本冲突（409 Conflict）',
            content: `${conflictDetail} 请选择“加载最新版本”（将覆盖当前未保存改动），或“保留本地内容”手动对比处理。`,
            okText: '加载最新版本',
            cancelText: '保留本地内容',
            onOk: async () => {
              const latestDetail = await api.fetchDocDetail(targetDraft.docId);
              syncDocSummaryInList(latestDetail.doc);
              if (draftRef.current === null || draftRef.current.docId === targetDraft.docId) {
                const reloadedDraft = createDraftFromDoc(latestDetail.doc);
                setDraft(reloadedDraft);
                draftRef.current = reloadedDraft;
                setBacklinks(latestDetail.backlinks ?? []);
                dirtyRef.current = false;
                setIsDirty(false);
                setSaveStatus('idle');
              }
            },
          });
          return false;
        }
        handleApiFailure(err);
        return false;
      }
    },
    [clearAutoSaveTimer, handleApiFailure, syncDocSummaryInList],
  );

  //M 组件卸载前清理自动保存定时器。
  react.useEffect(() => {
    return () => {
      clearAutoSaveTimer();
    };
  }, [clearAutoSaveTimer]);

  //M 支持桌面端 Ctrl+S / Cmd+S 快捷键立即保存。
  react.useEffect(() => {
    const handleSaveShortcut = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        if (draftRef.current === null) return;
        event.preventDefault();
        void flushCurrentDraft();
      }
    };
    window.addEventListener('keydown', handleSaveShortcut);
    return () => {
      window.removeEventListener('keydown', handleSaveShortcut);
    };
  }, [flushCurrentDraft]);

  /**
   * 更新当前编辑草稿并启动 3 秒防抖自动保存。
   * @param updater 草稿状态更新函数。
   */
  const updateDraftWithAutoSave = react.useCallback(
    (updater: (prev: DocDraftState) => DocDraftState): void => {
      setDraft((prev) => {
        if (prev === null) return null;
        const next = updater(prev);
        draftRef.current = next;
        return next;
      });
      setIsDirty(true);
      dirtyRef.current = true;
      setSaveStatus('editing');
      clearAutoSaveTimer();
      autoSaveTimerRef.current = window.setTimeout(() => {
        void flushCurrentDraft();
      }, AUTO_SAVE_DELAY_MS);
    },
    [clearAutoSaveTimer, flushCurrentDraft],
  );

  /** 单调递增文档加载请求序号（防止快速切换文档时晚到的旧响应覆盖当前编辑态与反链）。 */
  const docLoadSeqRef = react.useRef<number>(0);

  /** 标记是否已完成首次 URL `?doc=<id>` 深度直达处理。 */
  const initialDeepLinkHandledRef = react.useRef<boolean>(false);

  /**
   * 切换并加载指定文档的完整详情与反向链接（切换前自动 flush 上一篇脏改动，并用单调序号阻断并发串写）。
   * @param targetDocId 目标文档 ID。
   * @param options 可选直达模式与回退列表配置。
   */
  const openDocById = react.useCallback(
    async (
      targetDocId: string,
      options?: {
        readonly isDeepLink?: boolean;                        /** 是否来自 URL `?doc=` 首次直达 */
        readonly fallbackDocs?: readonly types.KbDocSummary[];/** 直达失败时的默认回退列表 */
      },
    ): Promise<void> => {
      const reqSeq = docLoadSeqRef.current + 1;
      docLoadSeqRef.current = reqSeq;
      if (dirtyRef.current && draftRef.current !== null && draftRef.current.docId !== targetDocId) {
        await flushCurrentDraft();
        if (reqSeq !== docLoadSeqRef.current) return;
      }
      setViewMode('workspace');
      setSelectedDocId(targetDocId);
      setDetailLoading(true);
      if (isCompactViewportRef.current) {
        setMobileDetailOpen(true);
      }
      try {
        const [resp, linksResp] = await Promise.all([
          api.fetchDocDetail(targetDocId),
          api.fetchDocLinks(targetDocId).catch(() => null),
        ]);
        if (reqSeq !== docLoadSeqRef.current) return;
        syncDocSummaryInList(resp.doc);
        const nextDraft = createDraftFromDoc(resp.doc);
        setDraft(nextDraft);
        draftRef.current = nextDraft;
        setBacklinks(resp.backlinks ?? []);
        setOutgoingLinks(linksResp?.outgoing ?? []);
        setBacklinkItems(linksResp?.backlinks ?? []);
        setUnresolvedTargets(linksResp?.unresolvedTargets ?? []);
        setIsDirty(false);
        dirtyRef.current = false;
        setSaveStatus('idle');
        syncBrowserDocParam(resp.doc.id);
      } catch (err: unknown) {
        if (reqSeq !== docLoadSeqRef.current) return;
        if (options?.isDeepLink === true && err instanceof api.KbApiError && err.isUnauthorized) {
          initialDeepLinkHandledRef.current = false;
        }
        if (options?.isDeepLink === true && !(err instanceof api.KbApiError && err.isUnauthorized)) {
          const fallbackList = options.fallbackDocs ?? [];
          const fallbackDoc = fallbackList.find((item) => item.id !== targetDocId);
          if (fallbackDoc !== undefined) {
            void antd.message.warning('未找到指定文档或无访问权限，已为您打开默认文档');
            setDetailLoading(false);
            await openDocById(fallbackDoc.id);
            return;
          }
          void antd.message.warning('未找到指定文档或无访问权限');
          setSelectedDocId(null);
          setDraft(null);
          draftRef.current = null;
          syncBrowserDocParam(null);
          return;
        }
        handleApiFailure(err);
      } finally {
        if (reqSeq === docLoadSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [flushCurrentDraft, handleApiFailure, syncDocSummaryInList],
  );

  //M 应用首次挂载时拉取全库数据；与视口尺寸监听彻底解耦（跨 768px 缩放不重拉全库），若地址栏携带 `?doc=<id>` 则优先自动打开并带容错回退。
  react.useEffect(() => {
    if (startupInitRef.current) return;
    startupInitRef.current = true;
    void (async () => {
      const loadedDocs = await refreshOverview();
      if (loadedDocs === null || initialDeepLinkHandledRef.current) return;
      initialDeepLinkHandledRef.current = true;
      const requestedDocId = deepLink.parseDeepLinkDocId({ search: window.location.search });
      if (requestedDocId !== null) {
        await openDocById(requestedDocId, {
          isDeepLink: true,
          fallbackDocs: loadedDocs,
        });
      }
    })();
  }, [openDocById, refreshOverview]);

  /**
   * 新建 Markdown 文档或画布教程并直接选中打开。
   * @param docType 目标文档类型。
   * @param customTitle 可选指定标题。
   * @param customTags 可选附加标签数组。
   */
  const handleCreateNewDoc = react.useCallback(
    async (
      docType: types.KbDocType,
      customTitle?: string,
      customTags?: readonly string[],
    ): Promise<void> => {
      const reqSeq = docLoadSeqRef.current + 1;
      docLoadSeqRef.current = reqSeq;
      if (dirtyRef.current && draftRef.current !== null) {
        await flushCurrentDraft();
        if (reqSeq !== docLoadSeqRef.current) return;
      }
      const isCanvasType = api.isCanvasDocType(docType);
      let finalTitle = '未命名知识文档';
      if (isCanvasType) {
        finalTitle = '未命名画布教程';
      }
      if (customTitle !== undefined && customTitle.trim().length > 0) {
        finalTitle = customTitle.trim();
      }

      const initialTags: string[] = [...searchTagTokens];
      if (customTags !== undefined) {
        for (const tagItem of customTags) {
          initialTags.push(tagItem);
        }
      }
      if (isCanvasType && api.getEnumTagValue(initialTags, '类型') === undefined) {
        initialTags.push('类型.教程');
      }

      let initialContent = `# ${finalTitle}\n\n在此记录背景、核心方案与 [[相关文档]] 双链。\n`;
      let initialCanvas: types.KbCanvasData | undefined = undefined;
      if (isCanvasType) {
        initialContent = '';
        initialCanvas = api.createDefaultCanvasData(finalTitle);
      }

      const createInput: types.KbCreateDocInput = {
        title: finalTitle,
        docType,
        content: initialContent,
        canvas: initialCanvas,
        tags: api.dedupeTags(initialTags),
        pinned: navScope === 'pinned',
      };

      try {
        const resp = await api.createDoc(createInput);
        syncDocSummaryInList(resp.doc);
        if (reqSeq !== docLoadSeqRef.current) return;
        const nextDraft = createDraftFromDoc(resp.doc);
        setViewMode('workspace');
        setSelectedDocId(resp.doc.id);
        setDraft(nextDraft);
        draftRef.current = nextDraft;
        setBacklinks([]);
        setOutgoingLinks([]);
        setBacklinkItems([]);
        setUnresolvedTargets([]);
        setIsDirty(false);
        dirtyRef.current = false;
        setSaveStatus('saved');
        setGraphRefreshNonce((n) => n + 1);
        syncBrowserDocParam(resp.doc.id);
        if (isCompactViewportRef.current) {
          setMobileDetailOpen(true);
        }
        api
          .fetchDocLinks(resp.doc.id)
          .then((linksResp) => {
            if (
              reqSeq === docLoadSeqRef.current
              && draftRef.current !== null
              && draftRef.current.docId === resp.doc.id
            ) {
              setOutgoingLinks(linksResp.outgoing ?? []);
              setBacklinkItems(linksResp.backlinks ?? []);
              setUnresolvedTargets(linksResp.unresolvedTargets ?? []);
            }
          })
          .catch(() => undefined);
        api
          .listTags()
          .then((tagsResp) => setTags(tagsResp.tags))
          .catch(() => undefined);
        api
          .fetchHealth()
          .then((h) => setHealthInfo(h))
          .catch(() => undefined);
      } catch (err: unknown) {
        if (reqSeq !== docLoadSeqRef.current) return;
        handleApiFailure(err);
      }
    },
    [flushCurrentDraft, handleApiFailure, navScope, searchTagTokens, syncDocSummaryInList],
  );

  /**
   * 处理中栏单行回车快建输入框提交（自动分离标题与 `#标签`）。
   */
  const handleQuickCreateSubmit = async (): Promise<void> => {
    const parsed = api.parseQuickCreateInput(quickCreateText);
    if (parsed.title.length === 0) return;
    setQuickCreating(true);
    try {
      let targetType: types.KbDocType = 'markdown';
      if (navScope === 'canvas') {
        targetType = 'tutorial';
      }
      await handleCreateNewDoc(targetType, parsed.title, parsed.tags);
      setQuickCreateText('');
    } finally {
      setQuickCreating(false);
    }
  };

  /**
   * 删除当前选中的文档并更新列表状态。
   */
  const handleDeleteCurrentDoc = async (): Promise<void> => {
    if (draft === null) return;
    const deletingId = draft.docId;
    clearAutoSaveTimer();
    try {
      await api.deleteDoc(deletingId);
      setDocs((prev) => prev.filter((item) => item.id !== deletingId));
      setSelectedDocId(null);
      setDraft(null);
      draftRef.current = null;
      setBacklinks([]);
      setOutgoingLinks([]);
      setBacklinkItems([]);
      setUnresolvedTargets([]);
      setIsDirty(false);
      dirtyRef.current = false;
      setMobileDetailOpen(false);
      setGraphRefreshNonce((n) => n + 1);
      syncBrowserDocParam(null);
      void antd.message.success('文档已删除');
      void refreshOverview();
    } catch (err: unknown) {
      handleApiFailure(err);
    }
  };

  /**
   * 立即切换当前文档的置顶状态并落盘。
   */
  const handleTogglePin = async (): Promise<void> => {
    if (draft === null) return;
    const nextDraft: DocDraftState = {
      ...draft,
      pinned: !draft.pinned,
    };
    setDraft(nextDraft);
    draftRef.current = nextDraft;
    await flushCurrentDraft(nextDraft);
  };

  /**
   * 立即切换当前文档类型（Markdown 文档 <-> 画布教程）并落盘。
   * @param nextType 目标文档类型。
   */
  const handleSwitchDocType = async (nextType: types.KbDocType): Promise<void> => {
    if (draft === null || draft.docType === nextType) return;
    let nextCanvas = draft.canvas;
    if (api.isCanvasDocType(nextType) && nextCanvas.nodes.length === 0) {
      nextCanvas = api.createDefaultCanvasData(draft.title);
    }
    const nextDraft: DocDraftState = {
      ...draft,
      docType: nextType,
      canvas: nextCanvas,
    };
    setDraft(nextDraft);
    draftRef.current = nextDraft;
    await flushCurrentDraft(nextDraft);
  };

  /**
   * 立即更新当前文档的 `#属性.值` 枚举下拉标签并落盘。
   * @param attrName 枚举属性名（如 `类型`、`状态`、`领域`）。
   * @param nextValue 新取值（undefined 表示清除）。
   */
  const handleChangeEnumTag = async (attrName: string, nextValue: string | undefined): Promise<void> => {
    if (draft === null) return;
    const nextTags = api.setEnumTagValue(draft.tags, attrName, nextValue);
    const nextDraft: DocDraftState = {
      ...draft,
      tags: nextTags,
    };
    setDraft(nextDraft);
    draftRef.current = nextDraft;
    await flushCurrentDraft(nextDraft);
  };

  /**
   * 添加一个自由 `#标签` 到当前文档并立即落盘。
   */
  const handleAddFreeTag = async (): Promise<void> => {
    if (draft === null) return;
    const cleanTag = api.normalizeTagLabel(newFreeTagText);
    if (cleanTag.length === 0) return;
    const nextTags = api.dedupeTags([...draft.tags, cleanTag]);
    const nextDraft: DocDraftState = {
      ...draft,
      tags: nextTags,
    };
    setNewFreeTagText('');
    setDraft(nextDraft);
    draftRef.current = nextDraft;
    await flushCurrentDraft(nextDraft);
  };

  /**
   * 从当前文档移除一个自由标签并立即落盘。
   * @param targetTag 待移除标签名。
   */
  const handleRemoveFreeTag = async (targetTag: string): Promise<void> => {
    if (draft === null) return;
    const lowerTarget = api.normalizeTagLabel(targetTag).toLowerCase();
    const nextTags = draft.tags.filter(
      (tagItem) => api.normalizeTagLabel(tagItem).toLowerCase() !== lowerTarget,
    );
    const nextDraft: DocDraftState = {
      ...draft,
      tags: nextTags,
    };
    setDraft(nextDraft);
    draftRef.current = nextDraft;
    await flushCurrentDraft(nextDraft);
  };

  /**
   * 在 Markdown 正文光标位置插入 `[[目标文档标题]]` 双链。
   * @param targetTitle 目标文档标题。
   */
  const handleInsertWikiLink = (targetTitle: string): void => {
    if (draft === null) return;
    const snippet = `[[${targetTitle}]]`;
    const textareaEl = textareaRef.current;
    if (textareaEl === null) {
      updateDraftWithAutoSave((prev) => ({
        ...prev,
        content: `${prev.content}${snippet}`,
      }));
      setWikilinkPickerOpen(false);
      return;
    }
    const startPos = textareaEl.selectionStart ?? draft.content.length;
    const endPos = textareaEl.selectionEnd ?? startPos;
    const nextContent = `${draft.content.slice(0, startPos)}${snippet}${draft.content.slice(endPos)}`;
    updateDraftWithAutoSave((prev) => ({
      ...prev,
      content: nextContent,
    }));
    setWikilinkPickerOpen(false);
    window.requestAnimationFrame(() => {
      textareaEl.focus();
      const nextCursor = startPos + snippet.length;
      textareaEl.setSelectionRange(nextCursor, nextCursor);
    });
  };

  /**
   * 处理 Markdown 预览区 `[[双链]]` 点击：命中已有文档直接打开，未命中则支持一键新建。
   * @param targetRef 双链引用的目标名称或 ID。
   */
  const handleClickWikiLink = (targetRef: string): void => {
    const matchedDoc = api.resolveWikiLinkTarget(targetRef, docs);
    if (matchedDoc !== undefined) {
      void openDocById(matchedDoc.id);
      return;
    }
    antd.Modal.confirm({
      title: `未找到文档「${targetRef}」`,
      content: '是否立即以此标题新建一篇 Markdown 知识文档并打开编辑？',
      okText: '立即新建',
      cancelText: '取消',
      onOk: async () => {
        await handleCreateNewDoc('markdown', targetRef);
      },
    });
  };

  /**
   * 导出全库 JSON 备份快照并触发本地文件下载。
   */
  const handleExportBackup = async (): Promise<void> => {
    setExporting(true);
    try {
      const exportResp = await api.exportAllDocs();
      const stamp = api.formatBackupFileStamp(Date.now());
      api.triggerJsonDownload(`jimubots-kb-backup-${stamp}.json`, exportResp);
      void antd.message.success(`已导出 ${String(exportResp.count)} 篇知识库文档备份`);
    } catch (err: unknown) {
      handleApiFailure(err);
    } finally {
      setExporting(false);
    }
  };

  /**
   * 向顶部统一搜索栏添加或移除一个 `#标签` 筛选胶囊（多标签严格 AND）。
   * @param rawTag 目标标签名称。
   */
  const toggleSearchTagToken = (rawTag: string): void => {
    const cleanTag = api.normalizeTagLabel(rawTag);
    if (cleanTag.length === 0) return;
    setSearchTagTokens((prev) => {
      const lowerClean = cleanTag.toLowerCase();
      const exists = prev.some((item) => item.toLowerCase() === lowerClean);
      if (exists) {
        return prev.filter((item) => item.toLowerCase() !== lowerClean);
      }
      return [...prev, cleanTag];
    });
    setViewMode('workspace');
  };

  /**
   * 处理顶部统一搜索框文本变更：当输入 `#标签` 后敲空格时自动转成胶囊 Token。
   * @param nextValue 输入框最新值。
   */
  const handleSearchInputChange = (nextValue: string): void => {
    if (nextValue.endsWith(' ')) {
      const parsed = api.parseSearchTokens(nextValue);
      if (parsed.tags.length > 0) {
        setSearchTagTokens((prev) => api.dedupeTags([...prev, ...parsed.tags]));
        setSearchInputText(parsed.keywords.join(' '));
        return;
      }
    }
    setSearchInputText(nextValue);
    if (nextValue.includes('#')) {
      setTagSuggestOpen(true);
    }
  };

  /**
   * 处理顶部统一搜索框键盘快捷键（回车转 `#标签` 胶囊、空框退格删尾部胶囊）。
   * @param event 键盘按下事件。
   */
  const handleSearchInputKeyDown = (event: react.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      const parsed = api.parseSearchTokens(searchInputText);
      if (parsed.tags.length > 0) {
        event.preventDefault();
        setSearchTagTokens((prev) => api.dedupeTags([...prev, ...parsed.tags]));
        setSearchInputText(parsed.keywords.join(' '));
        setTagSuggestOpen(false);
      }
      return;
    }
    if (event.key === 'Backspace' && searchInputText.length === 0 && searchTagTokens.length > 0) {
      event.preventDefault();
      setSearchTagTokens((prev) => prev.slice(0, prev.length - 1));
    }
  };

  /**
   * 启动左栏或中栏的拖拽调宽会话。
   * @param paneKind 被拖拽的栏位标识（left / mid）。
   * @param event 指针按下事件。
   */
  const handleStartResizePane = (
    paneKind: 'left' | 'mid',
    event: react.MouseEvent<HTMLDivElement>,
  ): void => {
    event.preventDefault();
    const startX = event.clientX;
    let startWidth = midPaneWidth;
    if (paneKind === 'left') {
      startWidth = leftPaneWidth;
    }
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const handleMouseMove = (moveEvent: MouseEvent): void => {
      const deltaX = moveEvent.clientX - startX;
      if (paneKind === 'left') {
        setLeftPaneWidth(clampPaneWidth(startWidth + deltaX, LEFT_PANE_MIN, LEFT_PANE_MAX));
        return;
      }
      setMidPaneWidth(clampPaneWidth(startWidth + deltaX, MID_PANE_MIN, MID_PANE_MAX));
    };

    const handleMouseUp = (): void => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  /**
   * 鉴权成功后统一刷新全库数据、图谱并补执行尚未完成的 URL `?doc=<id>` 深度直达。
   */
  const reloadAfterAuthSuccess = react.useCallback(async (): Promise<void> => {
    const loadedDocs = await refreshOverview();
    setGraphRefreshNonce((n) => n + 1);
    if (loadedDocs !== null && !initialDeepLinkHandledRef.current) {
      initialDeepLinkHandledRef.current = true;
      const requestedDocId = deepLink.parseDeepLinkDocId({ search: window.location.search });
      if (requestedDocId !== null) {
        await openDocById(requestedDocId, {
          isDeepLink: true,
          fallbackDocs: loadedDocs,
        });
      }
    }
  }, [openDocById, refreshOverview]);

  /**
   * 提交鉴权弹窗中的账号 + 密码表单（调用 `../api/auth/login` 并自动写入同源共享键 `'jimubots.web.token'`）。
   */
  const handlePasswordLogin = async (): Promise<void> => {
    const cleanUser = loginUsername.trim();
    if (cleanUser.length === 0 || loginPassword.length === 0) {
      setLoginError('请输入登录账号和密码');
      return;
    }
    setLoginPending(true);
    setLoginError('');
    try {
      const issuedToken = await api.loginWithPassword({
        username: cleanUser,
        password: loginPassword,
      });
      setTokenInput(issuedToken);
      setLoginPassword('');
      setAuthModalOpen(false);
      void antd.message.success('登录成功');
      await reloadAfterAuthSuccess();
    } catch (err: unknown) {
      setLoginError(api.getReadableError(err));
    } finally {
      setLoginPending(false);
    }
  };

  /**
   * 提交鉴权弹窗中的 Bearer 访问令牌并重新加载全库数据。
   */
  const handleSaveAuthToken = async (): Promise<void> => {
    api.setAuthToken(tokenInput);
    setLoginError('');
    setAuthModalOpen(false);
    await reloadAfterAuthSuccess();
  };

  /** 稳定的图谱打开文档回调，避免无关重渲染触发 GraphView 重载。 */
  const handleGraphOpenDoc = react.useCallback(
    (docId: string): void => {
      void openDocById(docId);
    },
    [openDocById],
  );

  /** 稳定的图谱返回三栏工作区回调。 */
  const handleGraphBackWorkspace = react.useCallback((): void => {
    setViewMode('workspace');
  }, []);

  /** 稳定的图谱 401 鉴权回调，避免父组件重渲染导致 GraphView 中止拉取并清空缩放/拖拽状态。 */
  const handleGraphUnauthorized = react.useCallback((): void => {
    setTokenInput(api.getAuthToken());
    setLoginError('');
    setAuthModalOpen(true);
  }, []);

  //M 实时解析顶部统一搜索框中的隐式 `#标签` 与空格关键词，与已选胶囊合并做严格 AND 过滤。
  const parsedLiveSearch = react.useMemo(
    () => api.parseSearchTokens(searchInputText),
    [searchInputText],
  );
  const effectiveSearchTags = react.useMemo(
    () => api.dedupeTags([...searchTagTokens, ...parsedLiveSearch.tags]),
    [parsedLiveSearch.tags, searchTagTokens],
  );

  const scopeCounts = react.useMemo((): Readonly<Record<types.KbNavScope, number>> => {
    let mdCount = 0;
    let canvasCount = 0;
    let pinnedCount = 0;
    for (const docItem of docs) {
      if (docItem.docType === 'markdown') mdCount += 1;
      if (api.isCanvasDocType(docItem.docType)) canvasCount += 1;
      if (docItem.pinned) pinnedCount += 1;
    }
    return {
      all: docs.length,          /** 全部知识数量 */
      markdown: mdCount,         /** 文档数量 */
      canvas: canvasCount,       /** 画布教程数量 */
      pinned: pinnedCount,       /** 置顶数量 */
    };
  }, [docs]);

  const filteredDocs = react.useMemo(() => {
    const matched = docs.filter((docItem) => {
      if (!api.matchesNavScope(docItem, navScope)) return false;
      return api.matchesDocSearch(docItem, effectiveSearchTags, parsedLiveSearch.keywords);
    });
    return [...matched].sort((a, b) => {
      if (a.pinned !== b.pinned) {
        if (a.pinned) return -1;
        return 1;
      }
      const timeA = new Date(a.updatedAt).getTime();
      const timeB = new Date(b.updatedAt).getTime();
      if (!Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB) {
        return timeB - timeA;
      }
      return a.title.localeCompare(b.title);
    });
  }, [docs, effectiveSearchTags, navScope, parsedLiveSearch.keywords]);

  //M 搜索下拉快选标签候选项（融合全库标签与枚举建议）。
  const suggestedTags = react.useMemo(() => {
    const hashMatch = /#([^\s#]*)$/u.exec(searchInputText);
    const filterPrefix = (hashMatch?.[1] ?? '').trim().toLowerCase();
    const activeLower = new Set(searchTagTokens.map((t) => t.toLowerCase()));
    const combined: types.KbTagCount[] = [...tags];
    const existingLower = new Set(tags.map((item) => item.tag.toLowerCase()));
    for (const enumGroup of api.KB_ENUM_TAG_GROUPS) {
      for (const opt of enumGroup.options) {
        const enumTag = `${enumGroup.attrName}.${opt}`;
        if (!existingLower.has(enumTag.toLowerCase())) {
          combined.push({ tag: enumTag, count: 0 });
        }
      }
    }
    return combined
      .filter((item) => {
        const lower = item.tag.toLowerCase();
        if (activeLower.has(lower)) return false;
        if (filterPrefix.length === 0) return true;
        return lower.includes(filterPrefix);
      })
      .slice(0, 18);
  }, [searchInputText, searchTagTokens, tags]);

  const antdThemeConfig = react.useMemo(() => {
    let algo = antd.theme.darkAlgorithm;
    let colorPrimary = '#4c7ef3';
    if (themeMode === 'light') {
      algo = antd.theme.defaultAlgorithm;
      colorPrimary = '#2f64e6';
    }
    return {
      algorithm: algo,
      token: {
        colorPrimary,
        borderRadius: 8,
      },
    };
  }, [themeMode]);

  /**
   * 渲染左侧导航视角与全库标签云内容（桌面左栏与移动端抽屉共用）。
   * @returns 导航与标签云元素。
   */
  const renderLeftSidebarContent = (): react.ReactElement => {
    const activeTokenSet = new Set(searchTagTokens.map((t) => t.toLowerCase()));
    return (
      <div className="kb-left-inner">
        <div className="kb-sidebar-section-title">知识视角</div>
        <div className="kb-scope-list">
          {NAV_SCOPE_ITEMS.map((item) => {
            let itemCls = 'kb-scope-item';
            if (viewMode === 'workspace' && navScope === item.scope) {
              itemCls = 'kb-scope-item active';
            }
            return (
              <button
                key={item.scope}
                type="button"
                className={itemCls}
                onClick={() => {
                  setNavScope(item.scope);
                  setViewMode('workspace');
                  setMobileNavOpen(false);
                }}
              >
                <span className="kb-scope-left">
                  <span className="kb-scope-icon">{item.icon}</span>
                  <span>{item.label}</span>
                </span>
                <span className="kb-scope-count">{scopeCounts[item.scope]}</span>
              </button>
            );
          })}
        </div>

        <div className="kb-sidebar-section-header">
          <span className="kb-sidebar-section-title">全库标签云</span>
          {searchTagTokens.length > 0 && (
            <button
              type="button"
              className="kb-sidebar-clear-btn"
              onClick={() => setSearchTagTokens([])}
            >
              清空筛选
            </button>
          )}
        </div>
        <div className="kb-tag-cloud">
          {tags.length === 0 && <div className="kb-tag-cloud-empty">暂无标签</div>}
          {tags.map((tagItem) => {
            const isSelected = activeTokenSet.has(tagItem.tag.toLowerCase());
            let tagCls = 'kb-cloud-tag';
            if (isSelected) {
              tagCls = 'kb-cloud-tag active';
            }
            return (
              <button
                key={tagItem.tag}
                type="button"
                className={tagCls}
                onClick={() => {
                  toggleSearchTagToken(tagItem.tag);
                  setMobileNavOpen(false);
                }}
              >
                <span className="kb-cloud-tag-name">#{tagItem.tag}</span>
                <span className="kb-cloud-tag-count">{tagItem.count}</span>
              </button>
            );
          })}
        </div>

        {healthInfo !== null && (
          <div className="kb-sidebar-footer">
            <span className="kb-health-dot" />
            <span className="kb-health-text">
              {healthInfo.docCount} 篇 · {healthInfo.tagCount} 标签 · v{healthInfo.version}
            </span>
          </div>
        )}
      </div>
    );
  };

  /**
   * 渲染右侧 Markdown 预览区（支持 GFM 与 `[[双链]]` 高亮直达）。
   * @param markdownSource 原始 Markdown 正文。
   * @returns 渲染后的预览容器元素。
   */
  const renderMarkdownPreview = (markdownSource: string): react.ReactElement => {
    const transformedMd = api.transformWikiLinksForMarkdown(markdownSource);
    let previewBody = '*暂无内容，点击编辑区开始书写知识...*';
    if (transformedMd.trim().length > 0) {
      previewBody = transformedMd;
    }
    return (
      <div className="kb-markdown-preview kb-markdown-body">
        <MarkdownRenderer
          remarkPlugins={[gfmRemarkPlugin]}
          urlTransform={transformMarkdownUrl}
          components={{
            /** 拦截 `kb-wikilink://` 虚拟协议渲染为高亮双链跳转胶囊。 */
            a(linkProps) {
              const rawHref = linkProps.href ?? '';
              if (rawHref.startsWith(api.KB_WIKILINK_PREFIX)) {
                const decodedTarget = decodeURIComponent(
                  rawHref.slice(api.KB_WIKILINK_PREFIX.length),
                );
                const existsDoc = api.resolveWikiLinkTarget(decodedTarget, docs) !== undefined;
                let linkCls = 'kb-wikilink-chip missing';
                if (existsDoc) {
                  linkCls = 'kb-wikilink-chip resolved';
                }
                return (
                  <a
                    href={`#wikilink-${encodeURIComponent(decodedTarget)}`}
                    className={linkCls}
                    onClick={(event) => {
                      event.preventDefault();
                      handleClickWikiLink(decodedTarget);
                    }}
                  >
                    <span className="kb-wikilink-bracket">[[</span>
                    {linkProps.children}
                    <span className="kb-wikilink-bracket">]]</span>
                  </a>
                );
              }
              return (
                <a href={rawHref} target="_blank" rel="noreferrer">
                  {linkProps.children}
                </a>
              );
            },
          }}
        >
          {previewBody}
        </MarkdownRenderer>
      </div>
    );
  };

  /**
   * 渲染文档底部的「出链与反向链接」双向链接面板（含本文引用出链、反向链接与未解析目标提示）。
   * @returns 双向链接面板元素。
   */
  const renderBacklinksFooter = (): react.ReactElement => {
    let displayBacklinks: readonly types.KbResolvedLinkItem[] = backlinkItems;
    if (displayBacklinks.length === 0 && backlinks.length > 0) {
      displayBacklinks = backlinks.map((refItem) => ({
        urn: `jimu://kb/${refItem.id}`,
        docId: refItem.id,
        entityKind: 'kb' as const,
        entityId: refItem.id,
        title: refItem.title,
        linkType: refItem.relation ?? 'wikilink',
        snippet: refItem.excerpt ?? '',
        anchor: '',
        rawTarget: refItem.title,
      }));
    }

    const renderEntityIcon = (item: types.KbResolvedLinkItem): string => {
      if (item.entityKind === 'ctlist') return '☑️';
      if (item.entityKind === 'mem') return '🧠';
      const matchedSummary = docs.find((d) => d.id === item.docId);
      if (matchedSummary !== undefined && api.isCanvasDocType(matchedSummary.docType)) {
        return '🎨';
      }
      return '📝';
    };

    const renderLinkTypeBadge = (item: types.KbResolvedLinkItem): string => {
      if (item.entityKind === 'ctlist') return '任务';
      if (item.entityKind === 'mem') return '记忆';
      if (item.linkType === 'canvas') return '画布';
      if (item.linkType === 'wikilink') return '双链';
      return item.linkType;
    };

    return (
      <div className="kb-backlinks-bar">
        <div className="kb-links-grid">
          <div className="kb-links-section">
            <div className="kb-backlinks-header">
              <span>↗️ 本文出链（引用目标 · {outgoingLinks.length}）</span>
            </div>
            {outgoingLinks.length === 0 && (
              <div className="kb-backlinks-empty">
                本文暂未引用其他文档；在正文输入 [[文档标题]] 即可建立双向链接。
              </div>
            )}
            {outgoingLinks.length > 0 && (
              <div className="kb-backlinks-list">
                {outgoingLinks.map((item) => {
                  const chipKey = `out-${item.urn}-${item.linkType}-${item.anchor}`;
                  let titleTooltip = item.urn;
                  if (item.snippet.length > 0) {
                    titleTooltip = item.snippet;
                  }
                  let displayTitle = item.title;
                  if (item.anchor.length > 0) {
                    displayTitle = `${item.title}#${item.anchor}`;
                  }
                  if (item.docId !== null) {
                    const targetDocId = item.docId;
                    return (
                      <button
                        key={chipKey}
                        type="button"
                        className="kb-backlink-chip"
                        title={titleTooltip}
                        onClick={() => {
                          void openDocById(targetDocId);
                        }}
                      >
                        <span>{renderEntityIcon(item)}</span>
                        <span className="kb-backlink-title">{displayTitle}</span>
                        <span className="kb-backlink-rel">{renderLinkTypeBadge(item)}</span>
                      </button>
                    );
                  }
                  if (item.entityKind === 'ctlist') {
                    const ctlistHref = deepLink.buildSafeCtlistItemHref({ entityId: item.entityId });
                    if (ctlistHref !== null) {
                      return (
                        <a
                          key={chipKey}
                          className="kb-backlink-chip external ctlist-link"
                          href={ctlistHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={titleTooltip}
                        >
                          <span>{renderEntityIcon(item)}</span>
                          <span className="kb-backlink-title">{displayTitle}</span>
                          <span className="kb-backlink-rel">{renderLinkTypeBadge(item)}</span>
                          <span className="kb-backlink-ext-action">打开关联任务 ↗</span>
                        </a>
                      );
                    }
                  }
                  return (
                    <span key={chipKey} className="kb-backlink-chip external" title={titleTooltip}>
                      <span>{renderEntityIcon(item)}</span>
                      <span className="kb-backlink-title">{displayTitle}</span>
                      <span className="kb-backlink-rel">{renderLinkTypeBadge(item)}</span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          <div className="kb-links-section">
            <div className="kb-backlinks-header">
              <span>🔗 反向链接（引用本文 · {displayBacklinks.length}）</span>
            </div>
            {displayBacklinks.length === 0 && (
              <div className="kb-backlinks-empty">
                暂无其他文档引用本文；在其他文档中写入 [[{draft?.title ?? '本文标题'}]] 即可自动建立反向链接。
              </div>
            )}
            {displayBacklinks.length > 0 && (
              <div className="kb-backlinks-list">
                {displayBacklinks.map((item) => {
                  const chipKey = `in-${item.urn}-${item.linkType}`;
                  let titleTooltip = item.urn;
                  if (item.snippet.length > 0) {
                    titleTooltip = item.snippet;
                  }
                  if (item.docId !== null) {
                    const sourceDocId = item.docId;
                    return (
                      <button
                        key={chipKey}
                        type="button"
                        className="kb-backlink-chip"
                        title={titleTooltip}
                        onClick={() => {
                          void openDocById(sourceDocId);
                        }}
                      >
                        <span>{renderEntityIcon(item)}</span>
                        <span className="kb-backlink-title">{item.title}</span>
                        <span className="kb-backlink-rel">{renderLinkTypeBadge(item)}</span>
                      </button>
                    );
                  }
                  if (item.entityKind === 'ctlist') {
                    const ctlistHref = deepLink.buildSafeCtlistItemHref({ entityId: item.entityId });
                    if (ctlistHref !== null) {
                      return (
                        <a
                          key={chipKey}
                          className="kb-backlink-chip external ctlist-link"
                          href={ctlistHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={titleTooltip}
                        >
                          <span>{renderEntityIcon(item)}</span>
                          <span className="kb-backlink-title">{item.title}</span>
                          <span className="kb-backlink-rel">{renderLinkTypeBadge(item)}</span>
                          <span className="kb-backlink-ext-action">打开关联任务 ↗</span>
                        </a>
                      );
                    }
                  }
                  return (
                    <span key={chipKey} className="kb-backlink-chip external" title={titleTooltip}>
                      <span>{renderEntityIcon(item)}</span>
                      <span className="kb-backlink-title">{item.title}</span>
                      <span className="kb-backlink-rel">{renderLinkTypeBadge(item)}</span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {unresolvedTargets.length > 0 && (
          <div className="kb-links-section">
            <div className="kb-backlinks-header">
              <span>⚠️ 未解析目标（点击可快速新建 · {unresolvedTargets.length}）</span>
            </div>
            <div className="kb-backlinks-list">
              {unresolvedTargets.map((targetItem) => {
                const chipKey = `unres-${targetItem.rawTarget}-${targetItem.anchor}`;
                let anchorSuffix = '';
                if (targetItem.anchor.length > 0) {
                  anchorSuffix = `#${targetItem.anchor}`;
                }
                let tooltipText = `点击新建「${targetItem.rawTarget}」`;
                if (targetItem.snippet.length > 0) {
                  tooltipText = targetItem.snippet;
                }
                return (
                  <button
                    key={chipKey}
                    type="button"
                    className="kb-backlink-chip unresolved"
                    title={tooltipText}
                    onClick={() => handleClickWikiLink(targetItem.rawTarget)}
                  >
                    <span>＋</span>
                    <span className="kb-backlink-title">
                      [[{targetItem.rawTarget}
                      {anchorSuffix}]]
                    </span>
                    <span className="kb-backlink-rel">未创建</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  /**
   * 渲染右侧宽敞编辑与交互画布详情区。
   * @returns 详情区元素。
   */
  const renderDetailStage = (): react.ReactElement => {
    if (detailLoading && draft === null) {
      return (
        <div className="kb-detail-empty">
          <antd.Spin tip="正在加载知识文档..." />
        </div>
      );
    }

    if (draft === null) {
      return (
        <div className="kb-detail-empty">
          <div className="kb-detail-empty-card">
            <div className="kb-detail-empty-emoji">🧠</div>
            <h2>JimuBots 独立知识库</h2>
            <p>
              在左侧选择一篇知识文档，或直接新建 Markdown 笔记与交互式画布教程；使用 [[双链]] 与画布关联编织全库知识图谱。
            </p>
            <div className="kb-detail-empty-actions">
              <antd.Button
                type="primary"
                icon={<antdIcons.FileTextOutlined />}
                onClick={() => {
                  void handleCreateNewDoc('markdown');
                }}
              >
                新建 Markdown 文档
              </antd.Button>
              <antd.Button
                icon={<antdIcons.PartitionOutlined />}
                onClick={() => {
                  void handleCreateNewDoc('tutorial');
                }}
              >
                新建画布教程
              </antd.Button>
              <antd.Button
                icon={<antdIcons.DeploymentUnitOutlined />}
                onClick={() => {
                  setGraphRefreshNonce((n) => n + 1);
                  setViewMode('graph');
                }}
              >
                查看全库关系图谱
              </antd.Button>
            </div>
          </div>
        </div>
      );
    }

    const saveMeta = SAVE_STATUS_META[saveStatus];
    const freeTags = api.extractFreeTags(draft.tags);
    const isCanvasMode = api.isCanvasDocType(draft.docType);
    const otherDocsForLink = docs.filter((item) => item.id !== draft.docId);

    let pinBtnType: 'primary' | 'default' = 'default';
    let pinTooltipText = '置顶文档';
    if (draft.pinned) {
      pinBtnType = 'primary';
      pinTooltipText = '取消置顶';
    }

    let mdModeCls = 'kb-seg-btn';
    let canvasModeCls = 'kb-seg-btn';
    if (!isCanvasMode) {
      mdModeCls = 'kb-seg-btn active';
    }
    if (isCanvasMode) {
      canvasModeCls = 'kb-seg-btn active';
    }

    let splitBtnCls = 'kb-seg-btn';
    let editBtnCls = 'kb-seg-btn';
    let previewBtnCls = 'kb-seg-btn';
    if (markdownLayout === 'split') splitBtnCls = 'kb-seg-btn active';
    if (markdownLayout === 'edit') editBtnCls = 'kb-seg-btn active';
    if (markdownLayout === 'preview') previewBtnCls = 'kb-seg-btn active';

    return (
      <div className="kb-detail-container">
        {/* 顶行：移动端返回 + 标题输入 + 自动保存状态 + 快捷操作 */}
        <div className="kb-detail-topbar">
          {isCompactViewport && (
            <antd.Button
              size="small"
              icon={<antdIcons.ArrowLeftOutlined />}
              onClick={() => {
                void flushCurrentDraft();
                setMobileDetailOpen(false);
              }}
            >
              列表
            </antd.Button>
          )}
          <input
            type="text"
            className="kb-detail-title-input"
            value={draft.title}
            placeholder="输入知识标题..."
            onChange={(event) => {
              const nextTitle = event.target.value;
              updateDraftWithAutoSave((prev) => ({ ...prev, title: nextTitle }));
            }}
          />
          <div className="kb-detail-topbar-actions">
            <span className={saveMeta.cls}>{saveMeta.text}</span>
            <antd.Tooltip title="立即保存 (Ctrl+S)">
              <antd.Button
                size="small"
                type="text"
                icon={<antdIcons.SaveOutlined />}
                onClick={() => {
                  void flushCurrentDraft();
                }}
              />
            </antd.Tooltip>
            <div className="kb-segmented">
              <button
                type="button"
                className={mdModeCls}
                onClick={() => {
                  void handleSwitchDocType('markdown');
                }}
              >
                📝 文档
              </button>
              <button
                type="button"
                className={canvasModeCls}
                onClick={() => {
                  void handleSwitchDocType('tutorial');
                }}
              >
                🎨 画布
              </button>
            </div>
            <antd.Tooltip title={pinTooltipText}>
              <antd.Button
                size="small"
                type={pinBtnType}
                ghost={draft.pinned}
                icon={<antdIcons.PushpinOutlined />}
                onClick={() => {
                  void handleTogglePin();
                }}
              />
            </antd.Tooltip>
            <antd.Popconfirm
              title="确定永久删除这篇知识文档？"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => {
                void handleDeleteCurrentDoc();
              }}
            >
              <antd.Button
                size="small"
                type="text"
                danger
                icon={<antdIcons.DeleteOutlined />}
              />
            </antd.Popconfirm>
          </div>
        </div>

        {/* 属性栏：#属性.值 枚举下拉标签 + 自由 #标签 */}
        <div className="kb-detail-meta-bar">
          <div className="kb-enum-selects">
            {api.KB_ENUM_TAG_GROUPS.map((group) => {
              const currentVal = api.getEnumTagValue(draft.tags, group.attrName);
              return (
                <div key={group.attrName} className="kb-enum-pill">
                  <span className="kb-enum-pill-label">{group.attrName}</span>
                  <antd.Select
                    allowClear
                    size="small"
                    variant="borderless"
                    style={{ minWidth: 86 }}
                    placeholder="未设"
                    value={currentVal}
                    options={group.options.map((optVal) => ({
                      value: optVal,
                      label: optVal,
                    }))}
                    onChange={(nextVal) => {
                      let normalizedVal: string | undefined = undefined;
                      if (typeof nextVal === 'string' && nextVal.length > 0) {
                        normalizedVal = nextVal;
                      }
                      void handleChangeEnumTag(group.attrName, normalizedVal);
                    }}
                  />
                </div>
              );
            })}
          </div>

          <div className="kb-free-tags-row">
            {freeTags.map((tagName) => (
              <span key={tagName} className="kb-free-tag-chip">
                <span>#{tagName}</span>
                <button
                  type="button"
                  className="kb-free-tag-del"
                  aria-label={`移除标签 ${tagName}`}
                  onClick={() => {
                    void handleRemoveFreeTag(tagName);
                  }}
                >
                  ×
                </button>
              </span>
            ))}
            <input
              type="text"
              className="kb-free-tag-input"
              value={newFreeTagText}
              placeholder="+ 添加 #标签 回车"
              onChange={(event) => setNewFreeTagText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void handleAddFreeTag();
                }
              }}
            />
          </div>
        </div>

        {/* 主体编辑区：Markdown 文档模式 vs 交互画布教程模式 */}
        {!isCanvasMode && (
          <div className="kb-md-shell">
            <div className="kb-md-subbar">
              <div className="kb-segmented">
                {!isCompactViewport && (
                  <button
                    type="button"
                    className={splitBtnCls}
                    onClick={() => setMarkdownLayout('split')}
                  >
                    分栏
                  </button>
                )}
                <button
                  type="button"
                  className={editBtnCls}
                  onClick={() => setMarkdownLayout('edit')}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className={previewBtnCls}
                  onClick={() => setMarkdownLayout('preview')}
                >
                  预览
                </button>
              </div>
              <div className="kb-md-subbar-right">
                <antd.Popover
                  open={wikilinkPickerOpen}
                  onOpenChange={setWikilinkPickerOpen}
                  trigger="click"
                  placement="bottomRight"
                  content={
                    <div className="kb-wikilink-popover">
                      <div className="kb-wikilink-popover-title">选择要插入的 [[双链]] 文档</div>
                      {otherDocsForLink.length === 0 && (
                        <div className="kb-wikilink-popover-empty">暂无其他文档可链接</div>
                      )}
                      <div className="kb-wikilink-popover-list">
                        {otherDocsForLink.slice(0, 24).map((item) => {
                          let itemIcon = '📝';
                          if (api.isCanvasDocType(item.docType)) {
                            itemIcon = '🎨';
                          }
                          return (
                            <button
                              key={item.id}
                              type="button"
                              className="kb-wikilink-popover-item"
                              onClick={() => handleInsertWikiLink(item.title)}
                            >
                              <span>{itemIcon}</span>
                              <span>{item.title}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  }
                >
                  <antd.Button size="small" icon={<antdIcons.LinkOutlined />}>
                    插入 [[双链]]
                  </antd.Button>
                </antd.Popover>
                <span className="kb-word-count">{draft.content.length} 字符</span>
              </div>
            </div>

            <div className={`kb-md-panes layout-${markdownLayout}`}>
              {(markdownLayout === 'split' || markdownLayout === 'edit') && (
                <textarea
                  ref={textareaRef}
                  className="kb-md-textarea"
                  value={draft.content}
                  placeholder="支持标准 Markdown、表格、代码块，输入 [[文档标题]] 建立可点击双链..."
                  onChange={(event) => {
                    const nextBody = event.target.value;
                    updateDraftWithAutoSave((prev) => ({ ...prev, content: nextBody }));
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Tab') {
                      event.preventDefault();
                      const el = event.currentTarget;
                      const start = el.selectionStart;
                      const end = el.selectionEnd;
                      const nextBody = `${draft.content.slice(0, start)}  ${draft.content.slice(end)}`;
                      updateDraftWithAutoSave((prev) => ({ ...prev, content: nextBody }));
                      window.requestAnimationFrame(() => {
                        el.setSelectionRange(start + 2, start + 2);
                      });
                    }
                  }}
                />
              )}
              {(markdownLayout === 'split' || markdownLayout === 'preview') &&
                renderMarkdownPreview(draft.content)}
            </div>

            {renderBacklinksFooter()}
          </div>
        )}

        {isCanvasMode && (
          <div className="kb-canvas-host">
            <canvasEditor.CanvasEditor
              docId={draft.docId}
              canvas={draft.canvas}
              allDocs={docs}
              themeMode={themeMode}
              isCompactViewport={isCompactViewport}
              onChange={(nextCanvas) => {
                updateDraftWithAutoSave((prev) => ({ ...prev, canvas: nextCanvas }));
              }}
              onOpenLinkedDoc={(linkedDocId) => {
                void openDocById(linkedDocId);
              }}
            />
            {(outgoingLinks.length > 0
              || backlinkItems.length > 0
              || backlinks.length > 0
              || unresolvedTargets.length > 0) && renderBacklinksFooter()}
          </div>
        )}
      </div>
    );
  };

  let graphToggleType: 'primary' | 'default' = 'default';
  if (viewMode === 'graph') {
    graphToggleType = 'primary';
  }
  let themeIcon = <antdIcons.SunOutlined />;
  let themeTooltip = '切换为浅色主题';
  if (themeMode === 'light') {
    themeIcon = <antdIcons.MoonOutlined />;
    themeTooltip = '切换为深色主题';
  }

  let showListColumn = true;
  let showDetailColumn = true;
  if (isCompactViewport && mobileDetailOpen) {
    showListColumn = false;
  }
  if (isCompactViewport && !mobileDetailOpen) {
    showDetailColumn = false;
  }

  let newDocBtnLabel = '📝 新建文档';
  let newCanvasBtnLabel = '🎨 新建画布教程';
  let graphBtnLabel = '🕸️ 关系图谱';
  let midPaneStyle: react.CSSProperties | undefined = { width: midPaneWidth };
  if (isCompactViewport) {
    newDocBtnLabel = '📝';
    newCanvasBtnLabel = '🎨';
    graphBtnLabel = '🕸️';
    midPaneStyle = undefined;
  }

  return (
    <antd.ConfigProvider theme={antdThemeConfig}>
      <div className="kb-app-shell">
        {/* 顶部极简单行统一搜索栏 */}
        <header className="kb-topbar">
          <div className="kb-topbar-brand">
            {isCompactViewport && (
              <antd.Button
                size="small"
                type="text"
                icon={<antdIcons.MenuOutlined />}
                onClick={() => setMobileNavOpen(true)}
              />
            )}
            <span className="kb-brand-logo">🧩</span>
            <span className="kb-brand-title">独立知识库</span>
          </div>

          {/* 宽大统一搜索框：#标签 胶囊 Token + 空格 AND 检索 + 快选下拉 */}
          <div ref={searchBoxRef} className="kb-unified-search-wrap">
            <div
              className="kb-unified-search-box"
              onClick={() => setTagSuggestOpen(true)}
            >
              <antdIcons.SearchOutlined className="kb-search-icon" />
              {searchTagTokens.map((tokenTag) => (
                <span key={tokenTag} className="kb-search-token">
                  <span>#{tokenTag}</span>
                  <button
                    type="button"
                    className="kb-search-token-remove"
                    aria-label={`移除筛选标签 ${tokenTag}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleSearchTagToken(tokenTag);
                    }}
                  >
                    ×
                  </button>
                </span>
              ))}
              <input
                type="text"
                className="kb-unified-search-input"
                value={searchInputText}
                placeholder="搜标题/正文（空格 AND）或输入 #标签 快选..."
                onFocus={() => setTagSuggestOpen(true)}
                onChange={(event) => handleSearchInputChange(event.target.value)}
                onKeyDown={handleSearchInputKeyDown}
              />
              {(searchTagTokens.length > 0 || searchInputText.length > 0) && (
                <button
                  type="button"
                  className="kb-search-clear-btn"
                  title="清空全部检索条件"
                  onClick={(event) => {
                    event.stopPropagation();
                    setSearchTagTokens([]);
                    setSearchInputText('');
                  }}
                >
                  ×
                </button>
              )}
            </div>

            {tagSuggestOpen && suggestedTags.length > 0 && (
              <div className="kb-search-suggest-dropdown">
                <div className="kb-search-suggest-head">
                  点击添加 #标签 胶囊（多标签严格 AND）
                </div>
                <div className="kb-search-suggest-tags">
                  {suggestedTags.map((tagItem) => (
                    <button
                      key={tagItem.tag}
                      type="button"
                      className="kb-suggest-tag-btn"
                      onMouseDown={(event) => {
                        event.preventDefault();
                        toggleSearchTagToken(tagItem.tag);
                        setSearchInputText((prev) => prev.replace(/#[^\s#]*$/u, '').trim());
                        setTagSuggestOpen(false);
                      }}
                    >
                      <span>#{tagItem.tag}</span>
                      {tagItem.count > 0 && (
                        <span className="kb-suggest-tag-cnt">{tagItem.count}</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="kb-topbar-actions">
            <antd.Button
              size="small"
              type="primary"
              onClick={() => {
                void handleCreateNewDoc('markdown');
              }}
            >
              {newDocBtnLabel}
            </antd.Button>
            <antd.Button
              size="small"
              onClick={() => {
                void handleCreateNewDoc('tutorial');
              }}
            >
              {newCanvasBtnLabel}
            </antd.Button>
            <antd.Button
              size="small"
              type={graphToggleType}
              onClick={() => {
                if (viewMode === 'graph') {
                  setViewMode('workspace');
                  return;
                }
                void (async () => {
                  await flushCurrentDraft();
                  setGraphRefreshNonce((n) => n + 1);
                  setViewMode('graph');
                })();
              }}
            >
              {graphBtnLabel}
            </antd.Button>
            <antd.Tooltip title={themeTooltip}>
              <antd.Button
                size="small"
                icon={themeIcon}
                onClick={() => {
                  if (themeMode === 'dark') {
                    setThemeMode('light');
                    return;
                  }
                  setThemeMode('dark');
                }}
              />
            </antd.Tooltip>
            <antd.Tooltip title="一键导出本地 JSON 备份">
              <antd.Button
                size="small"
                loading={exporting}
                icon={<antdIcons.DownloadOutlined />}
                onClick={() => {
                  void handleExportBackup();
                }}
              />
            </antd.Tooltip>
            <antd.Tooltip title="配置访问令牌 (Bearer Token)">
              <antd.Button
                size="small"
                icon={<antdIcons.KeyOutlined />}
                onClick={() => {
                  setTokenInput(api.getAuthToken());
                  setAuthModalOpen(true);
                }}
              />
            </antd.Tooltip>
          </div>
        </header>

        {/* 主体工作区：三栏编辑工作区 vs 全库关系图谱 */}
        {viewMode === 'graph' && (
          <main className="kb-main-graph">
            <graphView.GraphView
              tags={tags}
              initialTag={searchTagTokens[0]}
              activeDocId={selectedDocId}
              outgoingLinks={outgoingLinks}
              backlinkItems={backlinkItems}
              themeMode={themeMode}
              refreshNonce={graphRefreshNonce}
              onOpenDoc={handleGraphOpenDoc}
              onBackWorkspace={handleGraphBackWorkspace}
              onUnauthorized={handleGraphUnauthorized}
            />
          </main>
        )}

        {viewMode === 'workspace' && (
          <main className="kb-workspace-tri">
            {/* 左栏：桌面常驻筛选与标签云 */}
            {!isCompactViewport && (
              <>
                <aside className="kb-left-pane" style={{ width: leftPaneWidth }}>
                  {renderLeftSidebarContent()}
                </aside>
                <div
                  className="kb-pane-resizer"
                  role="separator"
                  aria-orientation="vertical"
                  onMouseDown={(event) => handleStartResizePane('left', event)}
                />
              </>
            )}

            {/* 中栏：单行回车快建 + 极简单行文档列表 */}
            {showListColumn && (
              <>
                <section className="kb-mid-pane" style={midPaneStyle}>
                  <div className="kb-quick-create-bar">
                    <input
                      type="text"
                      className="kb-quick-create-input"
                      value={quickCreateText}
                      disabled={quickCreating}
                      placeholder="+ 回车快建文档（可带 #标签 如 架构 #领域.前端）"
                      onChange={(event) => setQuickCreateText(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void handleQuickCreateSubmit();
                        }
                      }}
                    />
                  </div>

                  <div className="kb-doc-list-meta">
                    <span>共 {filteredDocs.length} 篇</span>
                    <button
                      type="button"
                      className="kb-refresh-link"
                      onClick={() => {
                        void refreshOverview();
                      }}
                    >
                      刷新
                    </button>
                  </div>

                  <div className="kb-doc-list-scroll">
                    {docsLoading && docs.length === 0 && (
                      <div className="kb-list-loading">
                        <antd.Spin size="small" />
                        <span>加载中...</span>
                      </div>
                    )}
                    {!docsLoading && filteredDocs.length === 0 && (
                      <div className="kb-list-empty">
                        <div>没有匹配的知识文档</div>
                        <antd.Button
                          size="small"
                          type="link"
                          onClick={() => {
                            void handleCreateNewDoc('markdown');
                          }}
                        >
                          立即新建一篇
                        </antd.Button>
                      </div>
                    )}
                    {filteredDocs.map((docItem) => {
                      let rowCls = 'kb-doc-row';
                      if (selectedDocId === docItem.id) {
                        rowCls = 'kb-doc-row active';
                      }
                      let typeIcon = '📝';
                      if (api.isCanvasDocType(docItem.docType)) {
                        typeIcon = '🎨';
                      }
                      const previewTags = docItem.tags.slice(0, 2);
                      return (
                        <button
                          key={docItem.id}
                          type="button"
                          className={rowCls}
                          onClick={() => {
                            void openDocById(docItem.id);
                          }}
                        >
                          <span className="kb-doc-row-icon">{typeIcon}</span>
                          {docItem.pinned && <span className="kb-doc-row-pin">📌</span>}
                          <span className="kb-doc-row-title">{docItem.title}</span>
                          <span className="kb-doc-row-tags">
                            {previewTags.map((tagItem) => (
                              <span key={tagItem} className="kb-mini-tag">
                                {api.normalizeTagLabel(tagItem)}
                              </span>
                            ))}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
                {!isCompactViewport && (
                  <div
                    className="kb-pane-resizer"
                    role="separator"
                    aria-orientation="vertical"
                    onMouseDown={(event) => handleStartResizePane('mid', event)}
                  />
                )}
              </>
            )}

            {/* 右栏：宽敞编辑 / 交互画布区 */}
            {showDetailColumn && (
              <section className="kb-right-pane">{renderDetailStage()}</section>
            )}
          </main>
        )}

        {/* 移动端左侧筛选与标签云抽屉 */}
        <antd.Drawer
          title="知识库筛选与标签"
          placement="left"
          width={272}
          open={mobileNavOpen}
          onClose={() => setMobileNavOpen(false)}
          styles={{ body: { padding: 12 } }}
        >
          {renderLeftSidebarContent()}
        </antd.Drawer>

        {/* 独立知识库同源账号登录与高级访问令牌鉴权弹窗 */}
        <antd.Modal
          title="独立知识库登录鉴权"
          open={authModalOpen}
          footer={null}
          onCancel={() => setAuthModalOpen(false)}
        >
          <p className="kb-auth-desc">
            当前知识库服务需要登录身份校验。使用主站同源账号密码登录后，会话令牌将自动保存至本地并与任务清单共享登录态。
          </p>
          <div className="kb-auth-login-form">
            <antd.Input
              value={loginUsername}
              prefix={<antdIcons.UserOutlined />}
              placeholder="请输入登录账号"
              autoComplete="username"
              disabled={loginPending}
              onChange={(event) => setLoginUsername(event.target.value)}
              onPressEnter={() => {
                void handlePasswordLogin();
              }}
            />
            <antd.Input.Password
              value={loginPassword}
              prefix={<antdIcons.LockOutlined />}
              placeholder="请输入登录密码"
              autoComplete="current-password"
              disabled={loginPending}
              onChange={(event) => setLoginPassword(event.target.value)}
              onPressEnter={() => {
                void handlePasswordLogin();
              }}
            />
            {loginError.length > 0 && (
              <antd.Alert type="error" showIcon message={loginError} />
            )}
            <antd.Button
              type="primary"
              block
              loading={loginPending}
              onClick={() => {
                void handlePasswordLogin();
              }}
            >
              登录并连接知识库
            </antd.Button>
          </div>

          <div className="kb-auth-advanced-section">
            <button
              type="button"
              className="kb-auth-advanced-toggle"
              onClick={() => setAdvancedTokenOpen((prev) => !prev)}
            >
              <span>使用访问令牌登录（高级）</span>
              {advancedTokenOpen && <span>▴</span>}
              {!advancedTokenOpen && <span>▾</span>}
            </button>
            {advancedTokenOpen && (
              <div className="kb-auth-advanced-panel">
                <antd.Input.Password
                  value={tokenInput}
                  placeholder="请输入访问令牌（Bearer Token）"
                  onChange={(event) => setTokenInput(event.target.value)}
                  onPressEnter={() => {
                    void handleSaveAuthToken();
                  }}
                />
                <div className="kb-auth-footer-hint">
                  <antd.Button
                    size="small"
                    type="link"
                    danger
                    onClick={() => {
                      api.clearAuthToken();
                      setTokenInput('');
                    }}
                  >
                    清除本地已保存令牌
                  </antd.Button>
                  <antd.Button
                    size="small"
                    type="primary"
                    onClick={() => {
                      void handleSaveAuthToken();
                    }}
                  >
                    保存令牌并连接
                  </antd.Button>
                </div>
              </div>
            )}
          </div>
        </antd.Modal>
      </div>
    </antd.ConfigProvider>
  );
}

/**
 * 挂载独立知识库 React 根应用至 `#root`。
 */
function mountKnowledgeApp(): void {
  const rootEl = document.getElementById('root');
  if (rootEl === null) return;
  const reactRoot = reactDomClient.createRoot(rootEl);
  reactRoot.render(
    <react.StrictMode>
      <KnowledgeApp />
    </react.StrictMode>,
  );
}

mountKnowledgeApp();
