/**
 * 积木 AI 全站 URL 深度直达链接（Deep-Linking）解析、无刷同步与站内跳转工具模块：
 * 1. 统一支持 nav / item / doc / cat / view / layout 标准查询参数；
 * 2. 提供 replaceState 地址栏静默同步与 pushState + CustomEvent 站内零刷新跳转；
 * 3. 本模块零外部依赖，供 App.tsx、Checklist*、Knowledge* 与 MarkdownBody.tsx 共用。
 */

/** 站内深度直达链接触发的全局自定义事件名。 */
export const DEEP_LINK_EVENT = 'jimubots:deeplink';

/** 支持深度直达链接的主导航页签枚举。 */
export type DeepLinkNav = 'bots' | 'workspace' | 'checklist' | 'knowledge' | 'settings';

/** 知识库深度直达视图模式枚举。 */
export type DeepLinkKnowledgeView = 'board' | 'canvas';

/** 知识画布深度直达结构图形枚举。 */
export type DeepLinkKnowledgeLayout = 'tree-lr' | 'pyramid' | 'star';

/** 从 URL 查询参数解析得到的标准化深度直达状态对象。 */
export interface DeepLinkState {
  readonly nav?: DeepLinkNav;                /** 主导航页签标识 */
  readonly item?: string;                    /** 工作清单任务唯一 ID */
  readonly doc?: string;                     /** 知识库文档唯一 ID */
  readonly cat?: string;                     /** 知识库分类名称 */
  readonly view?: DeepLinkKnowledgeView;     /** 知识库主舞台视图模式 */
  readonly layout?: DeepLinkKnowledgeLayout; /** 知识画布图形排版形态 */
}

/** 同步更新浏览器地址栏时传入的局部深度直达状态补丁。 */
export interface DeepLinkSyncPatch {
  readonly nav: DeepLinkNav;                 /** 当前所在主导航页签 */
  readonly item?: string;                    /** 工作清单任务 ID（空串表示清除） */
  readonly doc?: string;                     /** 知识文档 ID（空串表示清除） */
  readonly cat?: string;                     /** 知识分类名称（空串表示清除） */
  readonly view?: DeepLinkKnowledgeView;     /** 知识视图模式（默认 board 省略参数） */
  readonly layout?: DeepLinkKnowledgeLayout; /** 知识画布形态（canvas 模式下同步） */
}

const VALID_NAVS = new Set<string>(['bots', 'workspace', 'checklist', 'knowledge', 'settings']);
const VALID_VIEWS = new Set<string>(['board', 'canvas']);
const VALID_LAYOUTS = new Set<string>(['tree-lr', 'pyramid', 'star']);
const DEEP_LINK_PARAM_KEYS: readonly string[] = ['nav', 'item', 'doc', 'cat', 'view', 'layout'];

/** 校验并规整允许枚举集合内的查询参数值。 */
function normalizeEnumParam<T extends string>(
  raw: string | null | undefined,
  allowed: ReadonlySet<string>,
): T | undefined {
  if (raw === null || raw === undefined) return undefined;

  const clean = raw.trim();
  if (allowed.has(clean)) return clean as T;

  return undefined;
}

/** 读取合法非空查询参数字符串。 */
function readCleanParam(params: URLSearchParams, key: string): string | undefined {
  const val = params.get(key);
  if (val === null) return undefined;

  const clean = val.trim();
  if (clean.length === 0) return undefined;

  return clean;
}

/** 根据非空键值对拼装完整页面深度直达 URL。 */
function buildDeepLinkUrl(pairs: readonly [string, string | undefined][]): string {
  const params = new URLSearchParams();
  for (const [key, val] of pairs) {
    if (val !== undefined && val.trim().length > 0) {
      params.set(key, val.trim());
    }
  }
  let base = '';
  if (typeof window !== 'undefined') {
    base = `${window.location.origin}${window.location.pathname}`;
  }
  return `${base}?${params.toString()}`;
}

/**
 * 从 URL 查询字符串（默认当前 window.location.search）中提取标准深度直达参数。
 * @param search 可选 `?nav=...` 查询字符串。
 * @returns 规整后的深度直达状态对象。
 */
export function readDeepLinkFromSearch(search?: string): DeepLinkState {
  let rawSearch = search;
  if (rawSearch === undefined && typeof window !== 'undefined') {
    rawSearch = window.location.search;
  }
  if (rawSearch === undefined || rawSearch.trim().length === 0) return {};

  const params = new URLSearchParams(rawSearch);
  return {
    nav: normalizeEnumParam<DeepLinkNav>(params.get('nav'), VALID_NAVS),
    item: readCleanParam(params, 'item'),
    doc: readCleanParam(params, 'doc'),
    cat: readCleanParam(params, 'cat'),
    view: normalizeEnumParam<DeepLinkKnowledgeView>(params.get('view'), VALID_VIEWS),
    layout: normalizeEnumParam<DeepLinkKnowledgeLayout>(params.get('layout'), VALID_LAYOUTS),
  };
}

/**
 * 使用 history.replaceState 无刷同步当前页面状态到浏览器地址栏（避免垃圾历史记录）。
 * @param patch 当前导航及关联的工作清单/知识库直达参数。
 */
export function syncDeepLinkToUrl(patch: DeepLinkSyncPatch): void {
  if (typeof window === 'undefined') return;

  const url = new URL(window.location.href);
  for (const key of DEEP_LINK_PARAM_KEYS) {
    url.searchParams.delete(key);
  }
  url.searchParams.set('nav', patch.nav);

  if (patch.nav === 'checklist' && patch.item !== undefined && patch.item.trim().length > 0) {
    url.searchParams.set('item', patch.item.trim());
  }
  if (patch.nav === 'knowledge') {
    if (patch.doc !== undefined && patch.doc.trim().length > 0) {
      url.searchParams.set('doc', patch.doc.trim());
    }
    if (patch.cat !== undefined && patch.cat.trim().length > 0) {
      url.searchParams.set('cat', patch.cat.trim());
    }
    if (patch.view === 'canvas') {
      url.searchParams.set('view', 'canvas');
      if (patch.layout !== undefined) {
        url.searchParams.set('layout', patch.layout);
      }
    }
  }

  const nextRelative = `${url.pathname}${url.search}${url.hash}`;
  const currentRelative = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextRelative !== currentRelative) {
    window.history.replaceState(null, '', nextRelative);
  }
}

/**
 * 构造指定工作清单任务的完整可复制深度直达链接。
 * @param itemId 工作清单任务唯一 ID。
 * @returns 完整 URL 字符串。
 */
export function buildChecklistItemUrl(itemId: string): string {
  return buildDeepLinkUrl([['nav', 'checklist'], ['item', itemId]]);
}

/**
 * 构造指定知识文档的完整可复制深度直达链接。
 * @param docId 知识库文档唯一 ID。
 * @returns 完整 URL 字符串。
 */
export function buildKnowledgeDocUrl(docId: string): string {
  return buildDeepLinkUrl([['nav', 'knowledge'], ['doc', docId]]);
}

/**
 * 构造知识库画布形态（含可选分类过滤与布局模式）的完整直达链接。
 * @param input 可选知识分类名与画布结构形态。
 * @returns 完整 URL 字符串。
 */
export function buildKnowledgeCanvasUrl(input: {
  readonly category?: string; /** 可选知识分类名 */
  readonly layout?: string;   /** 可选画布结构形态 */
}): string {
  const cleanLayout = normalizeEnumParam<DeepLinkKnowledgeLayout>(input.layout, VALID_LAYOUTS);
  return buildDeepLinkUrl([
    ['nav', 'knowledge'],
    ['view', 'canvas'],
    ['cat', input.category],
    ['layout', cleanLayout],
  ]);
}

/**
 * 尝试拦截站内同源或 `?nav=...` 深度直达链接，执行 pushState 并广播 `jimubots:deeplink` 实现页内零刷新跳转。
 * @param href 链接原始 href 字符串。
 * @returns 若命中并完成站内跳转返回 true，外链或非直达路径返回 false。
 */
export function tryNavigateInternalDeepLink(href: string): boolean {
  if (typeof window === 'undefined') return false;

  const cleanHref = href.trim();
  if (cleanHref.length === 0 || cleanHref.startsWith('#')) return false;

  let parsed: URL;
  try {
    parsed = new URL(cleanHref, window.location.href);
  } catch {
    return false;
  }

  if (parsed.origin !== window.location.origin) return false;
  if (parsed.pathname !== window.location.pathname && parsed.pathname !== '/') return false;

  const detail = readDeepLinkFromSearch(parsed.search);
  if (detail.nav === undefined) return false;

  const nextUrl = `${window.location.pathname}${parsed.search}${parsed.hash}`;
  window.history.pushState(null, '', nextUrl);
  window.dispatchEvent(new CustomEvent<DeepLinkState>(DEEP_LINK_EVENT, { detail }));
  return true;
}
