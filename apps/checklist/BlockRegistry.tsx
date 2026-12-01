/**
 * 积木清单可扩展多类型块引擎（BlockRegistry）：
 * - 提供动态注册与解析机制（`registerBlockRenderer` / `resolveBlockRenderer`）；
 * - 内置 `'markdown'`（由主视图 Tiptap / GFM 渲染）、`'image'`（支持选图/拖拽/粘贴截图的独立图片块）、
 *   `'todo'`（块内即时落盘互动清单块）、`'arch'`（复刻 `/arch` 的渐进披露互动架构图解块）、
 *   `'flow'`（真实 `@xyflow/react` 交互画布）与 `'mindmap'`（树形 JSON 自动排版思维导图）；
 * - 对任意未注册的 `'custom:*'` 或扩展类型块提供优雅的通用结构化 JSON 视图与编辑兜底；
 * - 所有可视化块严格遵守虚拟滚动高度契约（持久化 `data.height` 260~860px + 底边拖拽调高 + 全屏弹窗编辑 + 3s 自动落盘）。
 */
import * as xyflow from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import * as React from 'react';
import * as reactDom from 'react-dom';
import * as checklistImageMod from './ChecklistImage.tsx';

/** 块作者角色类型。 */
export type ChecklistBlockAuthorRole = 'human' | 'ai';

/** AI 署名块管理员审核状态枚举（#915）。 */
export type ChecklistBlockReviewStatus = 'approved' | 'changes_requested' | 'commented';

/** AI 署名块管理员审核标注记录（#915 认可 / 批注 / 打回修改）。 */
export interface ChecklistBlockReview {
  readonly status: ChecklistBlockReviewStatus;    /** 审核状态（approved 认可 / changes_requested 打回修改 / commented 批注） */
  readonly note?: string;                         /** 可选批注或修改要求说明 */
  readonly reviewer: string;                      /** 审核人名称（如 管理员） */
  readonly reviewedAt: number;                    /** 审核毫秒时间戳 */
}

/** 主题模式类型。 */
export type BlockThemeMode = 'dark' | 'light';

/** 单块（Cell）完整数据结构（支持多类型块、统一块标题、结构化 data、多视角 views 与 AI 审核标注 review）。 */
export interface ChecklistBlock {
  readonly id: string;                              /** 块主键 ID（blk_<10hex>） */
  readonly title?: string;                          /** 可选块标题（全类型块统一支持） */
  readonly author: string;                          /** 作者名称（如 管理员 / 协作节点） */
  readonly authorRole: ChecklistBlockAuthorRole;    /** 作者角色（human / ai） */
  readonly type?: string;                           /** 块默认优先展示引擎（默认 markdown，可选 table / image / todo / arch / flow / mindmap / custom:*） */
  readonly content: string;                         /** Markdown 正文内容或摘要文本 */
  readonly data?: Record<string, unknown>;          /** 默认视角结构化块数据载荷（表格/清单/图解/图片/画布/导图/自定义组件 JSON） */
  readonly views?: Record<string, unknown>;         /** 同一块挂载的多视角数据映射（key 为视角类型名） */
  readonly review?: ChecklistBlockReview;           /** 可选管理员对 AI 署名块的审核标注记录（#915） */
  readonly createdAt: number;                       /** 创建毫秒时间戳 */
  readonly updatedAt: number;                       /** 最近更新毫秒时间戳 */
}

/** 思维导图干净树形 JSON 节点结构（人类可视化编辑与 AI 调 API 共享同一份树结构）。 */
export interface MindmapNode {
  readonly id: string;                 /** 节点唯一 ID */
  readonly text: string;               /** 节点标题文字 */
  readonly children: MindmapNode[];    /** 子分支节点列表 */
}

/** 块内互动清单单条检查项数据结构。 */
export interface TodoBlockItem {
  readonly id: string;            /** 检查项唯一 ID */
  readonly text: string;          /** 检查项主文本 */
  readonly done: boolean;         /** 是否已完成勾选 */
  readonly note?: string;         /** 可选浅色补充备注 */
  readonly linkItemId?: string;   /** 可选关联跳转节点 ID */
  readonly linkLabel?: string;    /** 可选跳转胶囊文案 */
}

/** 块内互动清单块（`type: 'todo'`）结构化载荷。 */
export interface TodoBlockData {
  readonly title?: string;            /** 可选清单块标题 */
  readonly items: TodoBlockItem[];    /** 清单行列表 */
}

/** 架构图解块顶部原子概念签数据结构。 */
export interface ArchConceptChip {
  readonly key: string;           /** 概念简称标签 */
  readonly title: string;         /** 概念完整标题 */
  readonly summary: string;       /** 一句话核心定义 */
  readonly anchor?: string;       /** 可选页内锚点标识 */
  readonly linkItemId?: string;   /** 可选关联跳转节点 ID */
}

/** 架构图解组块状态类型。 */
export type ArchChunkStatus = 'done' | 'doing' | 'todo';

/** 架构图解单个渐进披露组块卡片数据结构。 */
export interface ArchChunkCard {
  readonly id: string;                 /** 组块卡片唯一 ID */
  readonly orderTag: string;           /** 序号徽标（如 ① ② ③） */
  readonly title: string;              /** 组块标题 */
  readonly plainText: string;          /** 默认态唯一展示的一句大白话 */
  readonly status?: ArchChunkStatus;   /** 状态枚举（done / doing / todo） */
  readonly statusLabel?: string;       /** 状态展示文案（如 已落盘 / 进行中 / 待办） */
  readonly files?: string[];           /** 关联源码文件路径芯片 */
  readonly points?: string[];          /** 展开态核心要点列表 */
  readonly linkItemId?: string;        /** 可选直达节点 ID */
  readonly linkLabel?: string;         /** 可选直达按钮文案 */
}

/** 架构图解块视角类型。 */
export type ArchBlockLayout = 'cards' | 'pipeline';

/** 架构图解块（`type: 'arch'`）结构化载荷。 */
export interface ArchBlockData {
  readonly title?: string;                /** 图解主标题 */
  readonly subtitle?: string;             /** 图解副标题 */
  readonly layout?: ArchBlockLayout;      /** 视角模式（cards / pipeline） */
  readonly concepts?: ArchConceptChip[];  /** 可选顶部原子概念签列表 */
  readonly chunks: ArchChunkCard[];       /** 渐进披露组块卡片列表 */
}

/** 独立图片块（`type: 'image'`）结构化载荷。 */
export interface ImageBlockData {
  readonly url: string;        /** 图片相对受保护路径或完整 URL */
  readonly caption?: string;   /** 底部可选图片说明文字 */
  readonly filename?: string;  /** 上传文件名 */
}

/** 结构化表格块单列定义。 */
export interface TableBlockColumn {
  readonly key: string;       /** 列唯一键名 */
  readonly label: string;     /** 表头展示名称 */
  readonly width?: string;    /** 可选列宽（如 160px / 25%） */
}

/** 表格块（`type: 'table'`）结构化载荷。 */
export interface TableBlockData {
  readonly title?: string;                       /** 可选表格主标题 */
  readonly subtitle?: string;                    /** 可选表格副标题 */
  readonly columns: TableBlockColumn[];          /** 列定义数组 */
  readonly rows: Array<Record<string, string>>;  /** 数据行数组 */
}

/** 知识文档引用块（`type: 'kb_ref'`）结构化载荷。 */
export interface KbRefBlockData {
  readonly docId: string;             /** 目标知识库文档唯一标识（^[a-zA-Z0-9._-]{1,128}$） */
  readonly title?: string;            /** 可选知识文档标题 */
  readonly headingAnchor?: string;    /** 可选文档小节锚点 */
  readonly urn?: string;              /** 规范三栏 URN（jimu://kb/<docId>） */
}

/** `+ 视角` 菜单中可追加的内置视角描述项。 */
export interface AddableBlockViewOption {
  readonly type: string;            /** 视角类型标识 */
  readonly label: string;           /** 视角中文名称 */
  readonly badgeClassName: string;  /** 视角配色样式类 */
}

/** 结构化块落盘更新载荷（支持同块多视角增量更新与统一块标题）。 */
export interface BlockPatchPayload {
  readonly title?: string;                  /** 可选块标题（传空串表示清空） */
  readonly type?: string;                   /** 块默认优先展示引擎 */
  readonly content?: string;                /** 可选正文文本 */
  readonly data?: Record<string, unknown>;  /** 可选默认视角结构化数据对象 */
  readonly views?: Record<string, unknown>; /** 可选多视角增量更新映射 */
}

/** 多类型块渲染器通用入参。 */
export interface BlockRendererProps {
  readonly block: ChecklistBlock;                                                       /** 当前块记录 */
  readonly themeMode: BlockThemeMode;                                                   /** 当前深/浅色主题 */
  readonly autoEdit?: boolean;                                                          /** 可选：挂载后自动进入编辑态 */
  readonly onDirtyChange: (isDirty: boolean) => void;                                   /** 脏态变更回调 */
  readonly onSaveBlock: (blockId: string, payload: BlockPatchPayload) => Promise<void>; /** 落盘保存回调 */
  readonly onNavigateItem: (rawTarget: string) => void;                                 /** 块内节点跳转回调 */
}

/** 多类型块渲染器注册描述对象。 */
export interface BlockRendererSpec {
  readonly type: string;                                                /** 规范化块类型名 */
  readonly label: string;                                               /** 块头部显示的中文类型标签 */
  readonly badgeClassName: string;                                      /** 头部类型标签附加样式类 */
  readonly supportsMarkdownEdit: boolean;                               /** 是否支持双击进入 Tiptap Markdown 编辑 */
  readonly render?: (props: BlockRendererProps) => React.JSX.Element;   /** 非 Markdown 块的自定义视图渲染函数 */
}

/** 画布/导图持久化状态。 */
type CanvasSaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

/** 画布高度持久化默认值与安全边界（px）。 */
const DEFAULT_CANVAS_HEIGHT_PX = 440;
const MIN_CANVAS_HEIGHT_PX = 260;
const MAX_CANVAS_HEIGHT_PX = 860;

/** 结构化块改动后防抖自动落盘时长（毫秒）。 */
const CANVAS_AUTOSAVE_DELAY_MS = 3_000;

/** 思维导图自动树形排版间距常量（px）。 */
const MINDMAP_HORIZONTAL_GAP_PX = 230;
const MINDMAP_VERTICAL_GAP_PX = 68;

/**
 * 将画布高度数值夹逼在 260~860px 之间，缺省回退 440px。
 * @param rawHeight 原始高度值。
 * @returns 合法整数像素高度。
 */
function clampCanvasHeight(rawHeight: unknown): number {
  if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) return DEFAULT_CANVAS_HEIGHT_PX;

  return Math.max(MIN_CANVAS_HEIGHT_PX, Math.min(MAX_CANVAS_HEIGHT_PX, Math.round(rawHeight)));
}

/**
 * 判断未知值是否为普通对象记录。
 * @param candidate 待检测值。
 * @returns 是否为非空非数组对象。
 */
function isPlainRecord(candidate: unknown): candidate is Record<string, unknown> {
  return typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate);
}

/**
 * 生成短随机节点/连线 ID。
 * @param prefix 领域前缀（如 node / mm）。
 * @returns 唯一短标识字符串。
 */
function generateCanvasElementId(prefix: string): string {
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 7);
  return `${prefix}_${timePart}_${randPart}`;
}

/**
 * 规范化块类型字符串（空值回退为 `'markdown'`）。
 * @param rawBlockType 原始块类型字段。
 * @returns 规范化后的块类型标识。
 */
export function normalizeBlockType(rawBlockType: string | undefined): string {
  if (typeof rawBlockType !== 'string') return 'markdown';

  const trimmed = rawBlockType.trim();
  if (trimmed.length === 0) return 'markdown';

  return trimmed;
}

/**
 * 构造新建画布块（`type: 'flow'`）的初始数据：2 个示例节点与 1 条连线。
 * @returns 画布块初始 `data` 对象。
 */
export function createInitialFlowData(): Record<string, unknown> {
  return {
    height: DEFAULT_CANVAS_HEIGHT_PX,
    nodes: [
      {
        id: 'node_start',
        position: { x: 80, y: 120 },
        data: { label: '开始节点' },
        sourcePosition: xyflow.Position.Right,
        targetPosition: xyflow.Position.Left,
      },
      {
        id: 'node_next',
        position: { x: 340, y: 120 },
        data: { label: '处理步骤' },
        sourcePosition: xyflow.Position.Right,
        targetPosition: xyflow.Position.Left,
      },
    ],
    edges: [
      {
        id: 'edge_start_next',
        source: 'node_start',
        target: 'node_next',
        type: 'smoothstep',
      },
    ],
  };
}

/**
 * 构造新建思维导图块（`type: 'mindmap'`）的初始数据：当前任务标题为根节点 + 3 个分支。
 * @param rootTitle 当前清单项标题。
 * @returns 思维导图块初始 `data` 对象。
 */
export function createInitialMindmapData(rootTitle: string): Record<string, unknown> {
  let cleanRootText = rootTitle.trim();
  if (cleanRootText.length === 0) {
    cleanRootText = '中心主题';
  }
  return {
    height: DEFAULT_CANVAS_HEIGHT_PX,
    root: {
      id: 'mm_root',
      text: cleanRootText,
      children: [
        { id: 'mm_branch_1', text: '核心目标', children: [] },
        { id: 'mm_branch_2', text: '关键拆解', children: [] },
        { id: 'mm_branch_3', text: '行动计划', children: [] },
      ],
    },
  };
}

/**
 * 构造新建互动清单块（`type: 'todo'`）的初始数据：含标题与 2 条示例可勾选项。
 * @returns 清单块初始 `data` 对象。
 */
export function createInitialTodoData(): Record<string, unknown> {
  return {
    title: '执行检查清单',
    items: [
      {
        id: 'todo_item_1',
        text: '明确核心目标与关键验收标准',
        done: false,
        note: '点击左侧圆圈即点即存，点击文字可原地修改',
      },
      {
        id: 'todo_item_2',
        text: '完成联调自测并补充结果记录',
        done: false,
      },
    ],
  };
}

/**
 * 构造新建架构图解块（`type: 'arch'`）的初始数据：含 2 个概念签与 3 张渐进披露组块卡片。
 * @returns 架构图解块初始 `data` 对象。
 */
export function createInitialArchData(): Record<string, unknown> {
  return {
    title: '系统架构渐进图解',
    subtitle: '默认只看一句大白话，点击卡片按需展开要点与代码入口',
    layout: 'cards',
    concepts: [
      {
        key: '统一入口',
        title: '统一请求与鉴权门卫',
        summary: '鉴权校验后再进入业务流',
      },
      {
        key: '结构化落盘',
        title: 'JSON 载荷事务落盘',
        summary: '块数据原生支持扩展结构',
      },
    ],
    chunks: [
      {
        id: 'arch_chunk_1',
        orderTag: '①',
        title: '入口接入与鉴权',
        plainText: '所有外部请求先经过门卫验明身份，非法流量当场拦截。',
        status: 'done',
        statusLabel: '已落盘',
        files: ['src/Main.ts'],
        points: [
          '统一校验 Bearer 会话令牌与访问范围',
          '异常参数立即 Fail-Fast 返回清晰错误',
        ],
      },
      {
        id: 'arch_chunk_2',
        orderTag: '②',
        title: '核心编排与动态分发',
        plainText: '按块类型注册表动态路由渲染，新增能力零侵入主视图。',
        status: 'doing',
        statusLabel: '进行中',
        files: ['apps/checklist/BlockRegistry.tsx'],
        points: [
          '统一注册表管理文本、清单、图解、画布与导图',
          '所有块共享双链跳转与「← 返回上一节点」历史栈',
        ],
      },
      {
        id: 'arch_chunk_3',
        orderTag: '③',
        title: '持久化与多端同步',
        plainText: '每次勾选或编辑即时落盘，刷新页面状态丝毫不丢。',
        status: 'todo',
        statusLabel: '待办',
        files: ['src/plugins/ctlist/Checklist.ts'],
        points: [
          '结构化 JSON 载荷自动兼容后续新增字段',
          '人机共写同一套数据契约，随时互读互改',
        ],
      },
    ],
  };
}

/**
 * 构造新建独立图片块（`type: 'image'`）的初始数据（空地址，展示上传/粘贴区）。
 * @returns 图片块初始 `data` 对象。
 */
export function createInitialImageData(): Record<string, unknown> {
  return {
    url: '',
    caption: '',
    filename: '',
  };
}

/**
 * 构造新建表格块（`type: 'table'`）的初始数据：适用于字段定义、HTTP API 清单与类型表。
 * @returns 表格块初始 `data` 对象。
 */
export function createInitialTableData(): Record<string, unknown> {
  return {
    title: '结构化数据表',
    subtitle: '支持单元格内 `代码` 高亮与 [[节点双链]] 跳转',
    columns: [
      { key: 'field', label: '字段 / 名称', width: '180px' },
      { key: 'spec', label: '类型 / 约束', width: '180px' },
      { key: 'desc', label: '说明与备注' },
    ],
    rows: [
      {
        field: '`id`',
        spec: '`string`',
        desc: '唯一主键标识（点击右上角「编辑表格」修改行与列）',
      },
      {
        field: '`status`',
        spec: "`'ready' | 'done'`",
        desc: '当前执行状态，支持行内反引号代码与双链跳转',
      },
    ],
  };
}

/** `kb_ref` 知识文档 ID 白名单格式正则（严防路径穿越与 `javascript:` / XSS 协议注入）。 */
export const KB_REF_DOC_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/u;

/**
 * 检测字符串是否包含 ASCII 控制字符（0x00~0x1F 或 0x7F）。
 * @param text 待检测文本。
 * @returns 存在控制字符返回 true。
 */
function hasKbRefControlChars(text: string): boolean {
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * 校验知识库文档 ID 是否满足安全格式白名单（仅允许 `^[a-zA-Z0-9._-]{1,128}$`，禁止 `..`、斜杠、反斜杠与控制字符）。
 * @param rawDocId 待校验文档 ID。
 * @returns 合法安全返回 true，否则返回 false。
 */
export function isSafeKbRefDocId(rawDocId: unknown): rawDocId is string {
  if (typeof rawDocId !== 'string') return false;
  if (rawDocId.length === 0 || rawDocId === '.') return false;
  if (rawDocId.includes('..') || rawDocId.includes('/') || rawDocId.includes('\\')) return false;
  if (hasKbRefControlChars(rawDocId)) return false;

  return KB_REF_DOC_ID_REGEX.test(rawDocId);
}

/**
 * 构造安全的知识库文档跳转相对地址（`../kb/?doc=<encodedDocId>`），严格校验 `docId` 杜绝 `javascript:` / XSS。
 * @param docId 目标知识文档 ID。
 * @param headingAnchor 可选小节锚点。
 * @returns 合法相对链接字符串；`docId` 非法时返回 null。
 */
export function buildSafeKbDocHref(docId: string, headingAnchor?: string): string | null {
  if (!isSafeKbRefDocId(docId)) return null;

  const baseHref = `../kb/?doc=${encodeURIComponent(docId)}`;
  if (typeof headingAnchor !== 'string') return baseHref;

  const cleanAnchor = headingAnchor.trim().replace(/^#+/u, '').trim();
  if (cleanAnchor.length === 0 || cleanAnchor.length > 128 || hasKbRefControlChars(cleanAnchor)) {
    return baseHref;
  }
  return `${baseHref}#${encodeURIComponent(cleanAnchor)}`;
}

/**
 * 构造新建知识文档引用块（`type: 'kb_ref'`）的结构化初始数据，自动归一化 `urn`。
 * @param spec 包含文档 ID、可选标题与可选小节锚点的入参对象。
 * @returns 知识文档引用块 `data` 对象。
 */
export function createInitialKbRefData(spec: {
  readonly docId: string;             /** 目标知识库文档 ID */
  readonly title?: string;            /** 可选知识文档标题 */
  readonly headingAnchor?: string;    /** 可选小节锚点 */
}): Record<string, unknown> {
  const output: Record<string, unknown> = {
    docId: spec.docId,
    urn: `jimu://kb/${spec.docId}`,
  };
  const cleanTitle = (spec.title ?? '').trim();
  if (cleanTitle.length > 0) {
    output.title = cleanTitle;
  }
  const cleanAnchor = (spec.headingAnchor ?? '').trim().replace(/^#+/u, '').trim();
  if (cleanAnchor.length > 0) {
    output.headingAnchor = cleanAnchor;
  }
  return output;
}

/** 多视角切换栏固定直观展示顺序（其余自定义键按字母升序排在末尾）。 */
const BLOCK_VIEW_DISPLAY_ORDER: readonly string[] = [
  'arch',
  'markdown',
  'table',
  'todo',
  'flow',
  'mindmap',
  'image',
  'kb_ref',
];

/** `+ 视角` 下拉菜单内置可追加视角列表。 */
export const ADDABLE_BLOCK_VIEWS: readonly AddableBlockViewOption[] = [
  { type: 'markdown', label: '文本', badgeClassName: 'is-markdown' },
  { type: 'todo', label: '清单', badgeClassName: 'is-todo' },
  { type: 'arch', label: '图解', badgeClassName: 'is-arch' },
  { type: 'table', label: '表格', badgeClassName: 'is-table' },
  { type: 'flow', label: '画布', badgeClassName: 'is-flow' },
  { type: 'mindmap', label: '导图', badgeClassName: 'is-mindmap' },
  { type: 'image', label: '图片', badgeClassName: 'is-image' },
];

/**
 * 比较两个视角类型键的展示顺序（内置按固定直观顺序，自定义键按字母升序）。
 * @param leftView 左侧视角类型键。
 * @param rightView 右侧视角类型键。
 * @returns 排序比较差值。
 */
function compareBlockViewOrder(leftView: string, rightView: string): number {
  const leftOrder = BLOCK_VIEW_DISPLAY_ORDER.indexOf(leftView);
  const rightOrder = BLOCK_VIEW_DISPLAY_ORDER.indexOf(rightView);
  if (leftOrder >= 0 && rightOrder >= 0) return leftOrder - rightOrder;
  if (leftOrder >= 0) return -1;
  if (rightOrder >= 0) return 1;

  return leftView.localeCompare(rightView);
}

/**
 * 解析单个块当前实际存在内容的全部视角键列表：
 * - 默认优先视角（`normalizeBlockType(block.type)`）永远动态排在最左第一位（索引 `0`）；
 * - 其余实际存在的视角按既定直观顺序（`arch`, `markdown`, `table`, `todo`, `flow`, `mindmap`, `image` + 自定义键字母序）依次排在后面。
 * @param block 目标块对象。
 * @returns 排序后的视角类型数组（索引 0 恒为默认主视角）。
 */
export function resolveBlockViewTypes(block: ChecklistBlock): string[] {
  const defaultView = normalizeBlockType(block.type);
  const viewKeySet = new Set<string>();
  if (isPlainRecord(block.views)) {
    for (const [rawKey, rawValue] of Object.entries(block.views)) {
      if (rawValue === null || rawValue === undefined) continue;

      const trimmedKey = rawKey.trim();
      if (trimmedKey.length === 0) continue;

      viewKeySet.add(normalizeBlockType(trimmedKey));
    }
  }

  if (block.content.trim().length > 0 && !viewKeySet.has('markdown')) {
    viewKeySet.add('markdown');
  }
  viewKeySet.delete(defaultView);

  const otherViews = Array.from(viewKeySet);
  otherViews.sort(compareBlockViewOrder);
  return [defaultView, ...otherViews];
}

/**
 * 从未知结构化对象中提取非空 `title` 字段。
 * @param candidate 待检测结构化载荷。
 * @returns 清理后的标题文本（无则返回空串）。
 */
function extractStructuredRecordTitle(candidate: unknown): string {
  if (!isPlainRecord(candidate)) return '';
  if (typeof candidate.title !== 'string') return '';

  return candidate.title.trim();
}

/**
 * 从 Markdown 正文提取首行非空标题文字（剥离 `#` 与 `*` 后截取前 36 字）。
 * @param markdownText Markdown 原文。
 * @returns 提取的摘要标题文本（无则返回空串）。
 */
function extractMarkdownHeadline(markdownText: string): string {
  const lines = markdownText.split(/\r?\n/u);
  for (const rawLine of lines) {
    const strippedLine = rawLine.replace(/[#*]/gu, '').trim();
    if (strippedLine.length === 0) continue;

    const chars = Array.from(strippedLine);
    if (chars.length <= 36) return strippedLine;

    return chars.slice(0, 36).join('');
  }
  return '';
}

/**
 * 获取块的简洁回退展示名（用于吸顶条与本页块目录）：
 * 优先 `block.title` → 结构化 `data.title` / `views[type].title` → Markdown 首行非空文字（剥离 `#`/`*` 前 36 字）→ 回退 `块 #${index + 1}`。
 * @param block 目标块对象。
 * @param index 块在列表中的索引（0-based）。
 * @returns 适合吸顶条与目录展示的块标题文本。
 */
export function getBlockDisplayTitle(block: ChecklistBlock, index: number): string {
  if (typeof block.title === 'string' && block.title.trim().length > 0) {
    return block.title.trim();
  }

  const defaultView = normalizeBlockType(block.type);
  const dataTitle = extractStructuredRecordTitle(block.data);
  if (dataTitle.length > 0) return dataTitle;

  if (isPlainRecord(block.views)) {
    const viewTitle = extractStructuredRecordTitle(block.views[defaultView]);
    if (viewTitle.length > 0) return viewTitle;
  }

  if (defaultView === 'kb_ref' && isPlainRecord(block.data) && typeof block.data.docId === 'string') {
    const cleanDocId = block.data.docId.trim();
    if (cleanDocId.length > 0) return cleanDocId;
  }

  let markdownSource = block.content;
  const markdownPayload = getBlockViewPayload(block, 'markdown');
  if (typeof markdownPayload === 'string' && markdownPayload.trim().length > 0) {
    markdownSource = markdownPayload;
  }
  const markdownHeadline = extractMarkdownHeadline(markdownSource);
  if (markdownHeadline.length > 0) return markdownHeadline;

  return `块 #${String(index + 1)}`;
}

/**
 * 读取指定块在某一视角下的有效数据载荷（优先 `block.views[viewType]`，缺省安全回退旧字段）。
 * @param block 目标块对象。
 * @param viewType 目标视角类型名。
 * @returns 该视角对应的数据载荷（markdown 视角返回 string，结构化视角返回对象或 undefined）。
 */
export function getBlockViewPayload(block: ChecklistBlock, viewType: string): unknown {
  const targetView = normalizeBlockType(viewType);
  if (targetView === 'markdown') {
    if (isPlainRecord(block.views) && typeof block.views.markdown === 'string') {
      return block.views.markdown;
    }
    return block.content;
  }

  if (isPlainRecord(block.views)) {
    const storedViewData = block.views[targetView];
    if (storedViewData !== undefined && storedViewData !== null) {
      return storedViewData;
    }
  }

  const defaultViewType = normalizeBlockType(block.type);
  if (targetView === defaultViewType) return block.data;

  return undefined;
}

/**
 * 为 `+ 视角` 新追加的视角构造默认初始载荷。
 * @param viewType 待初始化的视角类型。
 * @param fallbackTitle 可选上下文标题（用于思维导图根节点名称）。
 * @returns 初始视角数据载荷。
 */
export function createInitialViewPayload(viewType: string, fallbackTitle?: string): unknown {
  const normalizedView = normalizeBlockType(viewType);
  if (normalizedView === 'markdown') return '';
  if (normalizedView === 'todo') return createInitialTodoData();
  if (normalizedView === 'arch') return createInitialArchData();
  if (normalizedView === 'table') return createInitialTableData();
  if (normalizedView === 'flow') return createInitialFlowData();
  if (normalizedView === 'mindmap') return createInitialMindmapData(fallbackTitle ?? '中心主题');
  if (normalizedView === 'image') return createInitialImageData();

  return {};
}

/**
 * 将未知位置枚举字符串转换为合法 `xyflow.Position`。
 * @param rawPos 原始位置值。
 * @param fallbackPos 默认回退位置。
 * @returns 合法的 Position 枚举值。
 */
function parseFlowPosition(rawPos: unknown, fallbackPos: xyflow.Position): xyflow.Position {
  if (rawPos === xyflow.Position.Left) return xyflow.Position.Left;
  if (rawPos === xyflow.Position.Right) return xyflow.Position.Right;
  if (rawPos === xyflow.Position.Top) return xyflow.Position.Top;
  if (rawPos === xyflow.Position.Bottom) return xyflow.Position.Bottom;

  return fallbackPos;
}

/**
 * 从块持久化 `data` 防御性解析 React Flow 画布节点、连线与高度。
 * @param rawData 块 `data` 对象。
 * @returns 规范化后的画布初始状态。
 */
function parseFlowBlockData(rawData: Record<string, unknown> | undefined): {
  readonly nodes: xyflow.Node[];
  readonly edges: xyflow.Edge[];
  readonly height: number;
} {
  const height = clampCanvasHeight(rawData?.height);
  const parsedNodes: xyflow.Node[] = [];
  const rawNodes = rawData?.nodes;

  if (Array.isArray(rawNodes)) {
    for (let idx = 0; idx < rawNodes.length; idx += 1) {
      const candidate = rawNodes[idx];
      if (!isPlainRecord(candidate)) continue;

      let nodeId = `node_${String(idx + 1)}`;
      if (typeof candidate.id === 'string' && candidate.id.trim().length > 0) {
        nodeId = candidate.id.trim();
      }

      let posX = 80 + idx * 180;
      let posY = 120;
      if (isPlainRecord(candidate.position)) {
        if (typeof candidate.position.x === 'number' && Number.isFinite(candidate.position.x)) {
          posX = candidate.position.x;
        }
        if (typeof candidate.position.y === 'number' && Number.isFinite(candidate.position.y)) {
          posY = candidate.position.y;
        }
      }

      let labelText = nodeId;
      let extraData: Record<string, unknown> = {};
      if (isPlainRecord(candidate.data)) {
        extraData = { ...candidate.data };
        if (typeof candidate.data.label === 'string') {
          labelText = candidate.data.label;
        }
      }

      const flowNode: xyflow.Node = {
        id: nodeId,
        position: { x: posX, y: posY },
        data: { ...extraData, label: labelText },
        sourcePosition: parseFlowPosition(candidate.sourcePosition, xyflow.Position.Right),
        targetPosition: parseFlowPosition(candidate.targetPosition, xyflow.Position.Left),
      };
      if (typeof candidate.type === 'string' && candidate.type.trim().length > 0) {
        flowNode.type = candidate.type.trim();
      }
      parsedNodes.push(flowNode);
    }
  }

  const parsedEdges: xyflow.Edge[] = [];
  const rawEdges = rawData?.edges;
  if (Array.isArray(rawEdges)) {
    for (let idx = 0; idx < rawEdges.length; idx += 1) {
      const candidate = rawEdges[idx];
      if (!isPlainRecord(candidate)) continue;
      if (typeof candidate.source !== 'string' || typeof candidate.target !== 'string') continue;

      let edgeId = `edge_${candidate.source}_${candidate.target}_${String(idx)}`;
      if (typeof candidate.id === 'string' && candidate.id.trim().length > 0) {
        edgeId = candidate.id.trim();
      }

      const flowEdge: xyflow.Edge = {
        id: edgeId,
        source: candidate.source,
        target: candidate.target,
        type: 'smoothstep',
      };
      if (typeof candidate.type === 'string' && candidate.type.trim().length > 0) {
        flowEdge.type = candidate.type.trim();
      }
      if (typeof candidate.label === 'string' && candidate.label.length > 0) {
        flowEdge.label = candidate.label;
      }
      if (typeof candidate.animated === 'boolean') {
        flowEdge.animated = candidate.animated;
      }
      if (typeof candidate.sourceHandle === 'string') {
        flowEdge.sourceHandle = candidate.sourceHandle;
      }
      if (typeof candidate.targetHandle === 'string') {
        flowEdge.targetHandle = candidate.targetHandle;
      }
      parsedEdges.push(flowEdge);
    }
  }

  return { nodes: parsedNodes, edges: parsedEdges, height };
}

/**
 * 将运行时 React Flow 节点与连线清洗为干净可持久化的 JSON 对象（剥离选中/拖拽等临时字段）。
 * @param nodes 当前节点数组。
 * @param edges 当前连线数组。
 * @param height 当前画布高度（px）。
 * @returns 可直接落盘的 `data` 对象。
 */
function serializeFlowBlockData(
  nodes: readonly xyflow.Node[],
  edges: readonly xyflow.Edge[],
  height: number,
): Record<string, unknown> {
  const cleanNodes = nodes.map((nodeItem) => {
    const outputNode: Record<string, unknown> = {
      id: nodeItem.id,
      position: {
        x: Math.round(nodeItem.position.x),
        y: Math.round(nodeItem.position.y),
      },
      data: { ...nodeItem.data },
      sourcePosition: nodeItem.sourcePosition ?? xyflow.Position.Right,
      targetPosition: nodeItem.targetPosition ?? xyflow.Position.Left,
    };
    if (typeof nodeItem.type === 'string' && nodeItem.type.length > 0) {
      outputNode.type = nodeItem.type;
    }
    return outputNode;
  });

  const cleanEdges = edges.map((edgeItem) => {
    const outputEdge: Record<string, unknown> = {
      id: edgeItem.id,
      source: edgeItem.source,
      target: edgeItem.target,
      type: edgeItem.type ?? 'smoothstep',
    };
    if (typeof edgeItem.sourceHandle === 'string' && edgeItem.sourceHandle.length > 0) {
      outputEdge.sourceHandle = edgeItem.sourceHandle;
    }
    if (typeof edgeItem.targetHandle === 'string' && edgeItem.targetHandle.length > 0) {
      outputEdge.targetHandle = edgeItem.targetHandle;
    }
    if (typeof edgeItem.label === 'string' && edgeItem.label.length > 0) {
      outputEdge.label = edgeItem.label;
    }
    if (edgeItem.animated === true) {
      outputEdge.animated = true;
    }
    return outputEdge;
  });

  return {
    nodes: cleanNodes,
    edges: cleanEdges,
    height: clampCanvasHeight(height),
  };
}

/**
 * 读取 React Flow 节点的展示文字标签。
 * @param flowNode 目标节点。
 * @returns 节点展示文本。
 */
function getFlowNodeLabel(flowNode: xyflow.Node): string {
  const rawLabel = flowNode.data?.label;
  if (typeof rawLabel === 'string') return rawLabel;

  return flowNode.id;
}

/**
 * 递归防御性解析思维导图树节点。
 * @param rawNode 原始 JSON 节点。
 * @param fallbackId 缺失 ID 时的回退标识。
 * @returns 规范化后的思维导图节点。
 */
function parseMindmapNode(rawNode: unknown, fallbackId: string): MindmapNode {
  if (!isPlainRecord(rawNode)) {
    return { id: fallbackId, text: '未命名节点', children: [] };
  }

  let nodeId = fallbackId;
  if (typeof rawNode.id === 'string' && rawNode.id.trim().length > 0) {
    nodeId = rawNode.id.trim();
  }

  let nodeText = '未命名节点';
  if (typeof rawNode.text === 'string' && rawNode.text.trim().length > 0) {
    nodeText = rawNode.text.trim();
  }

  const parsedChildren: MindmapNode[] = [];
  if (Array.isArray(rawNode.children)) {
    for (let idx = 0; idx < rawNode.children.length; idx += 1) {
      parsedChildren.push(parseMindmapNode(rawNode.children[idx], `${nodeId}_${String(idx + 1)}`));
    }
  }

  return {
    id: nodeId,
    text: nodeText,
    children: parsedChildren,
  };
}

/**
 * 解析思维导图块 `data` 对象（含根节点树与画布高度）。
 * @param rawData 块持久化 `data` 字段。
 * @returns 规范化后的树根节点与画布高度。
 */
function parseMindmapBlockData(rawData: Record<string, unknown> | undefined): {
  readonly root: MindmapNode;
  readonly height: number;
} {
  const height = clampCanvasHeight(rawData?.height);
  if (rawData !== undefined && isPlainRecord(rawData.root)) {
    return {
      root: parseMindmapNode(rawData.root, 'mm_root'),
      height,
    };
  }
  return {
    root: {
      id: 'mm_root',
      text: '中心主题',
      children: [
        { id: 'mm_branch_1', text: '分支一', children: [] },
        { id: 'mm_branch_2', text: '分支二', children: [] },
      ],
    },
    height,
  };
}

/**
 * 在思维导图树中按 ID 查找目标节点。
 * @param currentNode 当前遍历节点。
 * @param targetId 目标节点 ID。
 * @returns 命中的节点或 undefined。
 */
function findMindmapNodeById(currentNode: MindmapNode, targetId: string): MindmapNode | undefined {
  if (currentNode.id === targetId) return currentNode;

  for (const childNode of currentNode.children) {
    const foundChild = findMindmapNodeById(childNode, targetId);
    if (foundChild !== undefined) return foundChild;
  }
  return undefined;
}

/**
 * 纯函数：在指定父节点下追加一个新的思维导图子节点。
 * @param currentNode 当前遍历节点。
 * @param parentId 目标父节点 ID。
 * @param newNode 待插入的新节点。
 * @returns 更新后的不可变树节点。
 */
function addMindmapChildNode(
  currentNode: MindmapNode,
  parentId: string,
  newNode: MindmapNode,
): MindmapNode {
  if (currentNode.id === parentId) {
    return {
      ...currentNode,
      children: [...currentNode.children, newNode],
    };
  }
  return {
    ...currentNode,
    children: currentNode.children.map((childNode) => addMindmapChildNode(childNode, parentId, newNode)),
  };
}

/**
 * 纯函数：在指定非根节点后方插入同级兄弟节点。
 * @param currentNode 当前遍历节点。
 * @param siblingTargetId 基准同级节点 ID。
 * @param newNode 待插入的新节点。
 * @returns 更新后的不可变树节点。
 */
function addMindmapSiblingNode(
  currentNode: MindmapNode,
  siblingTargetId: string,
  newNode: MindmapNode,
): MindmapNode {
  const nextChildren: MindmapNode[] = [];
  let insertedHere = false;

  for (const childNode of currentNode.children) {
    nextChildren.push(childNode);
    if (childNode.id === siblingTargetId) {
      nextChildren.push(newNode);
      insertedHere = true;
    }
  }
  if (insertedHere) {
    return {
      ...currentNode,
      children: nextChildren,
    };
  }
  return {
    ...currentNode,
    children: currentNode.children.map((childNode) => addMindmapSiblingNode(childNode, siblingTargetId, newNode)),
  };
}

/**
 * 纯函数：更新指定思维导图节点的标题文字。
 * @param currentNode 当前遍历节点。
 * @param targetId 目标节点 ID。
 * @param nextText 新标题文字。
 * @returns 更新后的不可变树节点。
 */
function renameMindmapTreeNode(
  currentNode: MindmapNode,
  targetId: string,
  nextText: string,
): MindmapNode {
  if (currentNode.id === targetId) {
    return { ...currentNode, text: nextText };
  }
  return {
    ...currentNode,
    children: currentNode.children.map((childNode) => renameMindmapTreeNode(childNode, targetId, nextText)),
  };
}

/**
 * 纯函数：删除指定非根节点及其完整子树。
 * @param currentNode 当前遍历节点。
 * @param targetId 待删除节点 ID。
 * @returns 更新后的不可变树节点。
 */
function deleteMindmapTreeBranch(currentNode: MindmapNode, targetId: string): MindmapNode {
  const filteredChildren: MindmapNode[] = [];
  for (const childNode of currentNode.children) {
    if (childNode.id === targetId) continue;

    filteredChildren.push(deleteMindmapTreeBranch(childNode, targetId));
  }
  return {
    ...currentNode,
    children: filteredChildren,
  };
}

/**
 * 纯函数：将干净树形 JSON 自动排版为从左到右的 React Flow 节点坐标与 `smoothstep` 曲线边。
 * @param rootNode 思维导图根节点。
 * @param selectedNodeId 当前选中的节点 ID。
 * @returns 排版后的 React Flow 节点与边数组。
 */
function layoutMindmapTree(
  rootNode: MindmapNode,
  selectedNodeId: string | null,
): { readonly nodes: xyflow.Node[]; readonly edges: xyflow.Edge[] } {
  const leafSpanCache = new Map<string, number>();

  /** 递归计算子树占用的纵向槽位数。 */
  const measureLeafSpan = (treeNode: MindmapNode): number => {
    const cachedSpan = leafSpanCache.get(treeNode.id);
    if (cachedSpan !== undefined) return cachedSpan;

    if (treeNode.children.length === 0) {
      leafSpanCache.set(treeNode.id, 1);
      return 1;
    }

    let totalSpan = 0;
    for (const childNode of treeNode.children) {
      totalSpan += measureLeafSpan(childNode);
    }
    const finalSpan = Math.max(1, totalSpan);
    leafSpanCache.set(treeNode.id, finalSpan);
    return finalSpan;
  };

  const laidOutNodes: xyflow.Node[] = [];
  const laidOutEdges: xyflow.Edge[] = [];

  /** 深度优先分配每个节点的居中纵坐标并生成父子平滑边。 */
  const placeSubtree = (treeNode: MindmapNode, depth: number, startRow: number): number => {
    const span = measureLeafSpan(treeNode);
    const xCoord = depth * MINDMAP_HORIZONTAL_GAP_PX;
    let yCoord = (startRow + (span - 1) / 2) * MINDMAP_VERTICAL_GAP_PX;

    if (treeNode.children.length > 0) {
      let cursorRow = startRow;
      const childCenters: number[] = [];
      for (const childNode of treeNode.children) {
        const childSpan = measureLeafSpan(childNode);
        const childY = placeSubtree(childNode, depth + 1, cursorRow);
        childCenters.push(childY);
        laidOutEdges.push({
          id: `mme_${treeNode.id}_${childNode.id}`,
          source: treeNode.id,
          target: childNode.id,
          type: 'smoothstep',
        });
        cursorRow += childSpan;
      }
      const firstY = childCenters[0];
      const lastY = childCenters[childCenters.length - 1];
      if (firstY !== undefined && lastY !== undefined) {
        yCoord = (firstY + lastY) / 2;
      }
    }

    let nodeClassName = 'chk-mm-node';
    if (depth === 0) {
      nodeClassName = 'chk-mm-node is-root';
    }
    if (depth === 1) {
      nodeClassName = 'chk-mm-node is-branch';
    }
    if (treeNode.id === selectedNodeId) {
      nodeClassName = `${nodeClassName} is-selected`;
    }

    laidOutNodes.push({
      id: treeNode.id,
      position: { x: Math.round(xCoord), y: Math.round(yCoord) },
      data: { label: treeNode.text },
      sourcePosition: xyflow.Position.Right,
      targetPosition: xyflow.Position.Left,
      draggable: false,
      selected: treeNode.id === selectedNodeId,
      className: nodeClassName,
    });

    return yCoord;
  };

  placeSubtree(rootNode, 0, 0);
  return { nodes: laidOutNodes, edges: laidOutEdges };
}

/**
 * 格式化画布/导图自动保存状态提示文字。
 * @param saveState 当前保存状态。
 * @returns 中文状态文本。
 */
function getCanvasSaveStatusLabel(saveState: CanvasSaveState): string {
  if (saveState === 'dirty') return '待自动保存…';
  if (saveState === 'saving') return '保存中…';
  if (saveState === 'saved') return '已保存';
  if (saveState === 'error') return '保存失败';

  return '';
}

/** 块底边可上下拖拽调高手柄属性。 */
interface CanvasHeightResizerProps {
  readonly currentHeight: number;                      /** 当前容器高度（px） */
  readonly onPreviewHeight: (nextHeight: number) => void;  /** 拖动过程中实时预览高度 */
  readonly onCommitHeight: (finalHeight: number) => void;  /** 松手或双击复位后落盘高度 */
}

/**
 * 可视化块底边拖拽调高手柄（支持 260~860px 上下拖拽与双击复位 440px）。
 * @param props 调高手柄属性。
 * @returns 手柄交互条元素。
 */
function CanvasHeightResizer(props: CanvasHeightResizerProps): React.JSX.Element {
  const heightRef = React.useRef<number>(props.currentHeight);
  heightRef.current = props.currentHeight;

  /** 开始按住底边上下拖拽调高。 */
  const handlePointerDown = (pointerEvent: React.PointerEvent<HTMLDivElement>): void => {
    if (pointerEvent.button !== 0) return;

    pointerEvent.preventDefault();
    const startY = pointerEvent.clientY;
    const startHeight = heightRef.current;
    let latestHeight = startHeight;

    const handleMove = (moveEvent: PointerEvent): void => {
      latestHeight = clampCanvasHeight(startHeight + (moveEvent.clientY - startY));
      heightRef.current = latestHeight;
      props.onPreviewHeight(latestHeight);
    };

    const handleUp = (): void => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
      if (latestHeight !== startHeight) {
        props.onCommitHeight(latestHeight);
      }
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
  };

  /** 双击底边手柄复位默认高度 440px。 */
  const handleDoubleClick = (): void => {
    if (heightRef.current === DEFAULT_CANVAS_HEIGHT_PX) return;

    heightRef.current = DEFAULT_CANVAS_HEIGHT_PX;
    props.onPreviewHeight(DEFAULT_CANVAS_HEIGHT_PX);
    props.onCommitHeight(DEFAULT_CANVAS_HEIGHT_PX);
  };

  return (
    <div
      className="chk-canvas-resizer"
      role="separator"
      aria-orientation="horizontal"
      aria-label="上下拖动调整画布高度（双击复位 440px）"
      title={`当前高度 ${String(props.currentHeight)}px · 上下拖动调高（双击复位）`}
      onPointerDown={handlePointerDown}
      onDoubleClick={handleDoubleClick}
    >
      <span className="chk-canvas-resizer-grip" aria-hidden="true" />
    </div>
  );
}

/**
 * React Flow 交互画布块内部实现（位于独立 ReactFlowProvider 内）。
 * @param props 块渲染属性。
 * @returns 画布块视图元素。
 */
function FlowBlockInner(props: BlockRendererProps): React.JSX.Element {
  const { block, themeMode, onDirtyChange, onSaveBlock } = props;
  const initialParsed = React.useMemo(() => parseFlowBlockData(block.data), [block.id]);

  const [nodes, setNodes, onNodesChange] = xyflow.useNodesState(initialParsed.nodes);
  const [edges, setEdges, onEdgesChange] = xyflow.useEdgesState(initialParsed.edges);
  const [canvasHeight, setCanvasHeight] = React.useState<number>(initialParsed.height);
  const [selectedNodeIds, setSelectedNodeIds] = React.useState<string[]>([]);
  const [selectedEdgeIds, setSelectedEdgeIds] = React.useState<string[]>([]);
  const [renamingNodeId, setRenamingNodeId] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState<string>('');
  const [isFullscreen, setIsFullscreen] = React.useState<boolean>(false);
  const [saveState, setSaveState] = React.useState<CanvasSaveState>('idle');

  const nodesRef = React.useRef<xyflow.Node[]>(nodes);
  nodesRef.current = nodes;
  const edgesRef = React.useRef<xyflow.Edge[]>(edges);
  edgesRef.current = edges;
  const heightRef = React.useRef<number>(canvasHeight);
  heightRef.current = canvasHeight;

  const rfInstanceRef = React.useRef<xyflow.ReactFlowInstance | null>(null);
  const autosaveTimerRef = React.useRef<number | null>(null);
  const dirtyRef = React.useRef<boolean>(false);
  const lastSerializedRef = React.useRef<string>(
    JSON.stringify(serializeFlowBlockData(initialParsed.nodes, initialParsed.edges, initialParsed.height)),
  );

  /** 清除待执行的 3 秒自动保存定时器。 */
  const clearAutosaveTimer = React.useCallback((): void => {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  /** 立即将当前画布节点、连线与高度落盘至后端原子块接口。 */
  const persistFlowNow = React.useCallback(
    async (
      nextNodes: readonly xyflow.Node[],
      nextEdges: readonly xyflow.Edge[],
      nextHeight: number,
    ): Promise<void> => {
      clearAutosaveTimer();
      const serializedPayload = serializeFlowBlockData(nextNodes, nextEdges, nextHeight);
      const payloadJson = JSON.stringify(serializedPayload);
      dirtyRef.current = false;
      setSaveState('saving');
      try {
        await onSaveBlock(block.id, { type: 'flow', data: serializedPayload });
        lastSerializedRef.current = payloadJson;
        if (!dirtyRef.current) {
          setSaveState('saved');
          onDirtyChange(false);
        }
      } catch {
        dirtyRef.current = true;
        setSaveState('error');
      }
    },
    [block.id, clearAutosaveTimer, onDirtyChange, onSaveBlock],
  );

  /** 标记画布脏态并调度 3 秒防抖自动落盘。 */
  const scheduleFlowAutosave = React.useCallback((): void => {
    clearAutosaveTimer();
    dirtyRef.current = true;
    setSaveState('dirty');
    onDirtyChange(true);
    autosaveTimerRef.current = window.setTimeout(() => {
      void persistFlowNow(nodesRef.current, edgesRef.current, heightRef.current);
    }, CANVAS_AUTOSAVE_DELAY_MS);
  }, [clearAutosaveTimer, onDirtyChange, persistFlowNow]);

  //M 当外部（如 AI 调接口）更新了当前块 data 且本地无未保存改动时，同步最新画布状态。
  React.useEffect(() => {
    if (dirtyRef.current) return;

    const incoming = parseFlowBlockData(block.data);
    const incomingJson = JSON.stringify(serializeFlowBlockData(incoming.nodes, incoming.edges, incoming.height));
    if (incomingJson === lastSerializedRef.current) return;

    lastSerializedRef.current = incomingJson;
    setNodes(incoming.nodes);
    setEdges(incoming.edges);
    setCanvasHeight(incoming.height);
  }, [block.data, setEdges, setNodes]);

  //M 组件卸载时清理自动保存定时器。
  React.useEffect(() => {
    return () => {
      clearAutosaveTimer();
    };
  }, [clearAutosaveTimer]);

  //M 全屏弹窗模式下监听 Esc 关闭（若正在重命名节点则优先取消重命名）。
  React.useEffect(() => {
    if (!isFullscreen) return;

    const handleEsc = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key !== 'Escape') return;
      if (renamingNodeId !== null) return;

      keyboardEvent.preventDefault();
      setIsFullscreen(false);
    };
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('keydown', handleEsc);
    };
  }, [isFullscreen, renamingNodeId]);

  /** 从节点连线句柄拖出新连线。 */
  const handleConnect = React.useCallback(
    (connection: xyflow.Connection): void => {
      setEdges((prevEdges) => {
        const nextEdges = xyflow.addEdge({ ...connection, type: 'smoothstep' }, prevEdges);
        edgesRef.current = nextEdges;
        return nextEdges;
      });
      scheduleFlowAutosave();
    },
    [scheduleFlowAutosave, setEdges],
  );

  /** 节点拖拽停止后触发 3 秒防抖保存。 */
  const handleNodeDragStop = React.useCallback((): void => {
    scheduleFlowAutosave();
  }, [scheduleFlowAutosave]);

  /** 监听画布当前选中的节点与连线 ID。 */
  const handleSelectionChange = React.useCallback(
    (selectionParams: xyflow.OnSelectionChangeParams): void => {
      setSelectedNodeIds(selectionParams.nodes.map((nodeItem) => nodeItem.id));
      setSelectedEdgeIds(selectionParams.edges.map((edgeItem) => edgeItem.id));
    },
    [],
  );

  /** 键盘 Backspace/Delete 删除节点或连线后调度保存。 */
  const handleElementsDeleted = React.useCallback((): void => {
    scheduleFlowAutosave();
  }, [scheduleFlowAutosave]);

  /** 工具栏新增节点。 */
  const handleAddNode = (): void => {
    const existingCount = nodesRef.current.length;
    const newNodeId = generateCanvasElementId('node');
    const colOffset = (existingCount % 4) * 180;
    const rowOffset = Math.floor(existingCount / 4) * 100;
    const createdNode: xyflow.Node = {
      id: newNodeId,
      position: { x: 100 + colOffset, y: 100 + rowOffset },
      data: { label: `新节点 ${String(existingCount + 1)}` },
      sourcePosition: xyflow.Position.Right,
      targetPosition: xyflow.Position.Left,
      selected: true,
    };

    const nextNodes = [
      ...nodesRef.current.map((nodeItem) => ({ ...nodeItem, selected: false })),
      createdNode,
    ];
    nodesRef.current = nextNodes;
    setNodes(nextNodes);
    setSelectedNodeIds([newNodeId]);
    setRenamingNodeId(newNodeId);
    setRenameDraft(getFlowNodeLabel(createdNode));
    scheduleFlowAutosave();
  };

  /** 打开指定节点的轻量行内重命名输入框。 */
  const openRenameForNode = (targetNode: xyflow.Node): void => {
    setRenamingNodeId(targetNode.id);
    setRenameDraft(getFlowNodeLabel(targetNode));
  };

  /** 点击工具栏重命名按钮（仅当选中单个节点时可用）。 */
  const handleClickRenameSelected = (): void => {
    const firstNodeId = selectedNodeIds[0];
    if (firstNodeId === undefined) return;

    const targetNode = nodesRef.current.find((nodeItem) => nodeItem.id === firstNodeId);
    if (targetNode === undefined) return;

    openRenameForNode(targetNode);
  };

  /** 提交节点重命名并调度自动保存。 */
  const handleCommitRename = (): void => {
    if (renamingNodeId === null) return;

    const trimmedLabel = renameDraft.trim();
    if (trimmedLabel.length === 0) {
      setRenamingNodeId(null);
      return;
    }

    const nextNodes = nodesRef.current.map((nodeItem) => {
      if (nodeItem.id !== renamingNodeId) return nodeItem;

      return {
        ...nodeItem,
        data: { ...nodeItem.data, label: trimmedLabel },
      };
    });
    nodesRef.current = nextNodes;
    setNodes(nextNodes);
    setRenamingNodeId(null);
    scheduleFlowAutosave();
  };

  /** 删除当前选中的全部节点与连线。 */
  const handleDeleteSelected = (): void => {
    if (selectedNodeIds.length === 0 && selectedEdgeIds.length === 0) return;

    const removeNodeSet = new Set(selectedNodeIds);
    const removeEdgeSet = new Set(selectedEdgeIds);
    const nextNodes = nodesRef.current.filter((nodeItem) => !removeNodeSet.has(nodeItem.id));
    const nextEdges = edgesRef.current.filter(
      (edgeItem) => !removeEdgeSet.has(edgeItem.id)
        && !removeNodeSet.has(edgeItem.source)
        && !removeNodeSet.has(edgeItem.target),
    );
    nodesRef.current = nextNodes;
    edgesRef.current = nextEdges;
    setNodes(nextNodes);
    setEdges(nextEdges);
    setSelectedNodeIds([]);
    setSelectedEdgeIds([]);
    if (renamingNodeId !== null && removeNodeSet.has(renamingNodeId)) {
      setRenamingNodeId(null);
    }
    scheduleFlowAutosave();
  };

  /** 触发画布自适应缩放居中。 */
  const handleFitView = (): void => {
    void rfInstanceRef.current?.fitView({ padding: 0.2, duration: 240 });
  };

  /** 拖拽底边调高松手后立即落盘新高度。 */
  const handleCommitHeight = (finalHeight: number): void => {
    heightRef.current = finalHeight;
    setCanvasHeight(finalHeight);
    void persistFlowNow(nodesRef.current, edgesRef.current, finalHeight);
  };

  const hasSelection = selectedNodeIds.length > 0 || selectedEdgeIds.length > 0;
  const canRename = selectedNodeIds.length === 1;
  const saveStatusLabel = getCanvasSaveStatusLabel(saveState);
  let statusClass = 'chk-canvas-status';
  if (saveState === 'error') {
    statusClass = 'chk-canvas-status is-error';
  }
  let fullscreenLabel = '全屏编辑';
  if (isFullscreen) {
    fullscreenLabel = '退出全屏';
  }
  let flowViewportStyle: React.CSSProperties = { height: `${String(canvasHeight)}px` };
  if (isFullscreen) {
    flowViewportStyle = { height: 'calc(100% - 44px)' };
  }

  const canvasWorkbench = (
    <div className="chk-canvas-workbench">
      <div className="chk-canvas-toolbar">
        <div className="chk-canvas-toolbar-left">
          <button type="button" className="chk-canvas-btn is-primary" onClick={handleAddNode}>
            + 节点
          </button>
          {canRename && (
            <button type="button" className="chk-canvas-btn" onClick={handleClickRenameSelected}>
              重命名
            </button>
          )}
          {hasSelection && (
            <button type="button" className="chk-canvas-btn is-danger" onClick={handleDeleteSelected}>
              删除选中
            </button>
          )}
          <button type="button" className="chk-canvas-btn" onClick={handleFitView}>
            适应视图
          </button>
        </div>
        <div className="chk-canvas-toolbar-right">
          {saveStatusLabel.length > 0 && <span className={statusClass}>{saveStatusLabel}</span>}
          <button
            type="button"
            className="chk-canvas-btn"
            onClick={() => setIsFullscreen((prevOpen) => !prevOpen)}
          >
            {fullscreenLabel}
          </button>
          <button
            type="button"
            className="chk-canvas-btn"
            disabled={saveState === 'saving'}
            onClick={() => {
              void persistFlowNow(nodesRef.current, edgesRef.current, heightRef.current);
            }}
          >
            保存
          </button>
        </div>
      </div>

      {renamingNodeId !== null && (
        <div className="chk-canvas-rename-bar">
          <span className="chk-canvas-rename-label">节点名称：</span>
          <input
            className="chk-canvas-rename-input"
            type="text"
            value={renameDraft}
            autoFocus
            onChange={(changeEvent) => setRenameDraft(changeEvent.target.value)}
            onKeyDown={(keyboardEvent) => {
              if (keyboardEvent.key === 'Enter' && !keyboardEvent.nativeEvent.isComposing) {
                keyboardEvent.preventDefault();
                handleCommitRename();
                return;
              }
              if (keyboardEvent.key === 'Escape') {
                keyboardEvent.preventDefault();
                setRenamingNodeId(null);
              }
            }}
          />
          <button type="button" className="chk-canvas-btn is-primary" onClick={handleCommitRename}>
            确认
          </button>
          <button
            type="button"
            className="chk-canvas-btn"
            onClick={() => setRenamingNodeId(null)}
          >
            取消
          </button>
        </div>
      )}

      <div className="chk-canvas-viewport" style={flowViewportStyle}>
        <xyflow.ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={handleConnect}
          onNodeDragStop={handleNodeDragStop}
          onNodesDelete={handleElementsDeleted}
          onEdgesDelete={handleElementsDeleted}
          onSelectionChange={handleSelectionChange}
          onNodeDoubleClick={(_mouseEvent, clickedNode) => openRenameForNode(clickedNode)}
          onInit={(instance) => {
            rfInstanceRef.current = instance;
          }}
          forceColorMode={themeMode}
          fitView
          fitViewOptions={{ padding: 0.2 }}
          proOptions={{ hideAttribution: true }}
        >
          <xyflow.Background />
          <xyflow.Controls />
          <xyflow.MiniMap pannable zoomable />
        </xyflow.ReactFlow>
      </div>

      {!isFullscreen && (
        <CanvasHeightResizer
          currentHeight={canvasHeight}
          onPreviewHeight={(nextHeight) => {
            heightRef.current = nextHeight;
            setCanvasHeight(nextHeight);
          }}
          onCommitHeight={handleCommitHeight}
        />
      )}
    </div>
  );

  if (isFullscreen) {
    const fullscreenModal = (
      <div className="chk-canvas-modal-backdrop" role="dialog" aria-modal="true" aria-label="画布块全屏编辑">
        <div className="chk-canvas-modal-stage">{canvasWorkbench}</div>
      </div>
    );
    return (
      <>
        <div className="chk-canvas-fullscreen-placeholder" style={{ height: `${String(canvasHeight)}px` }}>
          <span>画布正在全屏编辑中…</span>
          <button type="button" className="chk-canvas-btn is-primary" onClick={() => setIsFullscreen(false)}>
            返回正文视图
          </button>
        </div>
        {reactDom.createPortal(fullscreenModal, document.body)}
      </>
    );
  }

  return canvasWorkbench;
}

/**
 * 画布块顶层组件（提供独立 ReactFlowProvider 上下文隔离）。
 * @param props 块渲染属性。
 * @returns 带独立 Provider 的画布块元素。
 */
function FlowBlockView(props: BlockRendererProps): React.JSX.Element {
  return (
    <xyflow.ReactFlowProvider>
      <FlowBlockInner {...props} />
    </xyflow.ReactFlowProvider>
  );
}

/**
 * 思维导图块内部实现：基于干净树形 JSON 自动从左到右排版并支持全屏编辑与 3 秒自动落盘。
 * @param props 块渲染属性。
 * @returns 思维导图块视图元素。
 */
function MindmapBlockInner(props: BlockRendererProps): React.JSX.Element {
  const { block, themeMode, onDirtyChange, onSaveBlock } = props;
  const initialParsed = React.useMemo(() => parseMindmapBlockData(block.data), [block.id]);

  const [rootNode, setRootNode] = React.useState<MindmapNode>(initialParsed.root);
  const [canvasHeight, setCanvasHeight] = React.useState<number>(initialParsed.height);
  const [selectedNodeId, setSelectedNodeId] = React.useState<string>(initialParsed.root.id);
  const [renamingNodeId, setRenamingNodeId] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState<string>('');
  const [isFullscreen, setIsFullscreen] = React.useState<boolean>(false);
  const [saveState, setSaveState] = React.useState<CanvasSaveState>('idle');

  const rootRef = React.useRef<MindmapNode>(rootNode);
  rootRef.current = rootNode;
  const heightRef = React.useRef<number>(canvasHeight);
  heightRef.current = canvasHeight;

  const rfInstanceRef = React.useRef<xyflow.ReactFlowInstance | null>(null);
  const autosaveTimerRef = React.useRef<number | null>(null);
  const dirtyRef = React.useRef<boolean>(false);
  const lastSerializedRef = React.useRef<string>(
    JSON.stringify({ root: initialParsed.root, height: initialParsed.height }),
  );

  const laidOutGraph = React.useMemo(
    () => layoutMindmapTree(rootNode, selectedNodeId),
    [rootNode, selectedNodeId],
  );

  /** 清除待执行的 3 秒自动保存定时器。 */
  const clearAutosaveTimer = React.useCallback((): void => {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  /** 立即将思维导图树形 JSON 与高度落盘。 */
  const persistMindmapNow = React.useCallback(
    async (nextRoot: MindmapNode, nextHeight: number): Promise<void> => {
      clearAutosaveTimer();
      const payloadData: Record<string, unknown> = {
        root: nextRoot,
        height: clampCanvasHeight(nextHeight),
      };
      const payloadJson = JSON.stringify(payloadData);
      dirtyRef.current = false;
      setSaveState('saving');
      try {
        await onSaveBlock(block.id, { type: 'mindmap', data: payloadData });
        lastSerializedRef.current = payloadJson;
        if (!dirtyRef.current) {
          setSaveState('saved');
          onDirtyChange(false);
        }
      } catch {
        dirtyRef.current = true;
        setSaveState('error');
      }
    },
    [block.id, clearAutosaveTimer, onDirtyChange, onSaveBlock],
  );

  /** 标记导图脏态并调度 3 秒防抖自动落盘。 */
  const scheduleMindmapAutosave = React.useCallback((): void => {
    clearAutosaveTimer();
    dirtyRef.current = true;
    setSaveState('dirty');
    onDirtyChange(true);
    autosaveTimerRef.current = window.setTimeout(() => {
      void persistMindmapNow(rootRef.current, heightRef.current);
    }, CANVAS_AUTOSAVE_DELAY_MS);
  }, [clearAutosaveTimer, onDirtyChange, persistMindmapNow]);

  //M 外部更新 data 且当前无本地脏改动时自动同步树状态。
  React.useEffect(() => {
    if (dirtyRef.current) return;

    const incoming = parseMindmapBlockData(block.data);
    const incomingJson = JSON.stringify({ root: incoming.root, height: incoming.height });
    if (incomingJson === lastSerializedRef.current) return;

    lastSerializedRef.current = incomingJson;
    setRootNode(incoming.root);
    setCanvasHeight(incoming.height);
    if (findMindmapNodeById(incoming.root, selectedNodeId) === undefined) {
      setSelectedNodeId(incoming.root.id);
    }
  }, [block.data, selectedNodeId]);

  //M 组件卸载时清理定时器。
  React.useEffect(() => {
    return () => {
      clearAutosaveTimer();
    };
  }, [clearAutosaveTimer]);

  //M 全屏模式监听 Esc 退出（正在重命名节点时先由输入框处理 Esc）。
  React.useEffect(() => {
    if (!isFullscreen) return;

    const handleEsc = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key !== 'Escape') return;
      if (renamingNodeId !== null) return;

      keyboardEvent.preventDefault();
      setIsFullscreen(false);
    };
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('keydown', handleEsc);
    };
  }, [isFullscreen, renamingNodeId]);

  /** 在当前选中节点下添加子节点并立刻打开行内重命名。 */
  const handleAddChild = (): void => {
    const parentTarget = findMindmapNodeById(rootRef.current, selectedNodeId) ?? rootRef.current;
    const newBranch: MindmapNode = {
      id: generateCanvasElementId('mm'),
      text: '新子节点',
      children: [],
    };
    const nextRoot = addMindmapChildNode(rootRef.current, parentTarget.id, newBranch);
    rootRef.current = nextRoot;
    setRootNode(nextRoot);
    setSelectedNodeId(newBranch.id);
    setRenamingNodeId(newBranch.id);
    setRenameDraft(newBranch.text);
    scheduleMindmapAutosave();
  };

  /** 在当前选中的非根节点后方添加同级节点并立刻打开行内重命名。 */
  const handleAddSibling = (): void => {
    if (selectedNodeId === rootRef.current.id) return;

    const newSibling: MindmapNode = {
      id: generateCanvasElementId('mm'),
      text: '新同级节点',
      children: [],
    };
    const nextRoot = addMindmapSiblingNode(rootRef.current, selectedNodeId, newSibling);
    rootRef.current = nextRoot;
    setRootNode(nextRoot);
    setSelectedNodeId(newSibling.id);
    setRenamingNodeId(newSibling.id);
    setRenameDraft(newSibling.text);
    scheduleMindmapAutosave();
  };

  /** 打开指定导图节点的轻量行内重命名框。 */
  const openRenameMindmapNode = (targetId: string): void => {
    const targetNode = findMindmapNodeById(rootRef.current, targetId);
    if (targetNode === undefined) return;

    setSelectedNodeId(targetNode.id);
    setRenamingNodeId(targetNode.id);
    setRenameDraft(targetNode.text);
  };

  /** 提交导图节点文字修改并调度保存。 */
  const handleCommitMindmapRename = (): void => {
    if (renamingNodeId === null) return;

    const trimmedText = renameDraft.trim();
    if (trimmedText.length === 0) {
      setRenamingNodeId(null);
      return;
    }

    const nextRoot = renameMindmapTreeNode(rootRef.current, renamingNodeId, trimmedText);
    rootRef.current = nextRoot;
    setRootNode(nextRoot);
    setRenamingNodeId(null);
    scheduleMindmapAutosave();
  };

  /** 删除当前选中的非根节点分支。 */
  const handleDeleteBranch = (): void => {
    if (selectedNodeId === rootRef.current.id) return;

    const nextRoot = deleteMindmapTreeBranch(rootRef.current, selectedNodeId);
    rootRef.current = nextRoot;
    setRootNode(nextRoot);
    setSelectedNodeId(nextRoot.id);
    if (renamingNodeId === selectedNodeId) {
      setRenamingNodeId(null);
    }
    scheduleMindmapAutosave();
  };

  /** 触发导图视图自动居中缩放。 */
  const handleAutoCenter = (): void => {
    void rfInstanceRef.current?.fitView({ padding: 0.22, duration: 240 });
  };

  /** 底边拖拽调高松手后落盘高度。 */
  const handleCommitHeight = (finalHeight: number): void => {
    heightRef.current = finalHeight;
    setCanvasHeight(finalHeight);
    void persistMindmapNow(rootRef.current, finalHeight);
  };

  const isRootSelected = selectedNodeId === rootNode.id;
  const saveStatusLabel = getCanvasSaveStatusLabel(saveState);
  let statusClass = 'chk-canvas-status';
  if (saveState === 'error') {
    statusClass = 'chk-canvas-status is-error';
  }
  let fullscreenLabel = '全屏编辑';
  if (isFullscreen) {
    fullscreenLabel = '退出全屏';
  }

  let viewportStyle: React.CSSProperties = { height: `${String(canvasHeight)}px` };
  if (isFullscreen) {
    viewportStyle = { height: 'calc(100% - 44px)' };
  }

  const mindmapWorkbench = (
    <div className="chk-canvas-workbench">
      <div className="chk-canvas-toolbar">
        <div className="chk-canvas-toolbar-left">
          <button type="button" className="chk-canvas-btn is-primary" onClick={handleAddChild}>
            + 子节点
          </button>
          <button
            type="button"
            className="chk-canvas-btn"
            disabled={isRootSelected}
            onClick={handleAddSibling}
          >
            + 同级节点
          </button>
          <button
            type="button"
            className="chk-canvas-btn"
            onClick={() => openRenameMindmapNode(selectedNodeId)}
          >
            重命名
          </button>
          <button
            type="button"
            className="chk-canvas-btn is-danger"
            disabled={isRootSelected}
            onClick={handleDeleteBranch}
          >
            删除分支
          </button>
          <button type="button" className="chk-canvas-btn" onClick={handleAutoCenter}>
            自动居中
          </button>
        </div>
        <div className="chk-canvas-toolbar-right">
          {saveStatusLabel.length > 0 && <span className={statusClass}>{saveStatusLabel}</span>}
          <button
            type="button"
            className="chk-canvas-btn"
            onClick={() => setIsFullscreen((prevOpen) => !prevOpen)}
          >
            {fullscreenLabel}
          </button>
          <button
            type="button"
            className="chk-canvas-btn"
            disabled={saveState === 'saving'}
            onClick={() => {
              void persistMindmapNow(rootRef.current, heightRef.current);
            }}
          >
            保存
          </button>
        </div>
      </div>

      {renamingNodeId !== null && (
        <div className="chk-canvas-rename-bar">
          <span className="chk-canvas-rename-label">节点文字：</span>
          <input
            className="chk-canvas-rename-input"
            type="text"
            value={renameDraft}
            autoFocus
            onChange={(changeEvent) => setRenameDraft(changeEvent.target.value)}
            onKeyDown={(keyboardEvent) => {
              if (keyboardEvent.key === 'Enter' && !keyboardEvent.nativeEvent.isComposing) {
                keyboardEvent.preventDefault();
                handleCommitMindmapRename();
                return;
              }
              if (keyboardEvent.key === 'Escape') {
                keyboardEvent.preventDefault();
                setRenamingNodeId(null);
              }
            }}
          />
          <button type="button" className="chk-canvas-btn is-primary" onClick={handleCommitMindmapRename}>
            确认
          </button>
          <button
            type="button"
            className="chk-canvas-btn"
            onClick={() => setRenamingNodeId(null)}
          >
            取消
          </button>
        </div>
      )}

      <div className="chk-canvas-viewport" style={viewportStyle}>
        <xyflow.ReactFlow
          nodes={laidOutGraph.nodes}
          edges={laidOutGraph.edges}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable
          onNodeClick={(_mouseEvent, clickedNode) => setSelectedNodeId(clickedNode.id)}
          onNodeDoubleClick={(_mouseEvent, clickedNode) => openRenameMindmapNode(clickedNode.id)}
          onInit={(instance) => {
            rfInstanceRef.current = instance;
          }}
          forceColorMode={themeMode}
          fitView
          fitViewOptions={{ padding: 0.22 }}
          proOptions={{ hideAttribution: true }}
        >
          <xyflow.Background />
          <xyflow.Controls showInteractive={false} />
          <xyflow.MiniMap pannable zoomable />
        </xyflow.ReactFlow>
      </div>

      {!isFullscreen && (
        <CanvasHeightResizer
          currentHeight={canvasHeight}
          onPreviewHeight={(nextHeight) => {
            heightRef.current = nextHeight;
            setCanvasHeight(nextHeight);
          }}
          onCommitHeight={handleCommitHeight}
        />
      )}
    </div>
  );

  if (isFullscreen) {
    const fullscreenModal = (
      <div className="chk-canvas-modal-backdrop" role="dialog" aria-modal="true" aria-label="思维导图全屏编辑">
        <div className="chk-canvas-modal-stage">{mindmapWorkbench}</div>
      </div>
    );
    return (
      <>
        <div className="chk-canvas-fullscreen-placeholder" style={{ height: `${String(canvasHeight)}px` }}>
          <span>思维导图正在全屏编辑中…</span>
          <button type="button" className="chk-canvas-btn is-primary" onClick={() => setIsFullscreen(false)}>
            返回正文视图
          </button>
        </div>
        {reactDom.createPortal(fullscreenModal, document.body)}
      </>
    );
  }

  return mindmapWorkbench;
}

/**
 * 思维导图块顶层组件（提供独立 ReactFlowProvider 隔离状态）。
 * @param props 块渲染属性。
 * @returns 带独立 Provider 的思维导图块元素。
 */
function MindmapBlockView(props: BlockRendererProps): React.JSX.Element {
  return (
    <xyflow.ReactFlowProvider>
      <MindmapBlockInner {...props} />
    </xyflow.ReactFlowProvider>
  );
}

/**
 * 防御性解析块内互动清单（`type: 'todo'`）结构化数据。
 * @param rawData 块 `data` 对象。
 * @returns 规范化后的清单块数据。
 */
function parseTodoBlockData(rawData: Record<string, unknown> | undefined): TodoBlockData {
  let titleText = '';
  if (typeof rawData?.title === 'string') {
    titleText = rawData.title;
  }

  const parsedItems: TodoBlockItem[] = [];
  const rawItems = rawData?.items;
  if (Array.isArray(rawItems)) {
    for (let idx = 0; idx < rawItems.length; idx += 1) {
      const candidate = rawItems[idx];
      if (!isPlainRecord(candidate)) continue;

      let itemId = `todo_item_${String(idx + 1)}`;
      if (typeof candidate.id === 'string' && candidate.id.trim().length > 0) {
        itemId = candidate.id.trim();
      }

      let itemText = '';
      if (typeof candidate.text === 'string') {
        itemText = candidate.text;
      }

      let itemDone = false;
      if (candidate.done === true) {
        itemDone = true;
      }

      const cleanItem: {
        id: string;
        text: string;
        done: boolean;
        note?: string;
        linkItemId?: string;
        linkLabel?: string;
      } = {
        id: itemId,
        text: itemText,
        done: itemDone,
      };
      if (typeof candidate.note === 'string' && candidate.note.trim().length > 0) {
        cleanItem.note = candidate.note.trim();
      }
      if (typeof candidate.linkItemId === 'string' && candidate.linkItemId.trim().length > 0) {
        cleanItem.linkItemId = candidate.linkItemId.trim();
      }
      if (typeof candidate.linkLabel === 'string' && candidate.linkLabel.trim().length > 0) {
        cleanItem.linkLabel = candidate.linkLabel.trim();
      }
      parsedItems.push(cleanItem);
    }
  }

  const result: { title?: string; items: TodoBlockItem[] } = {
    items: parsedItems,
  };
  if (titleText.length > 0) {
    result.title = titleText;
  }
  return result;
}

/**
 * 将互动清单块数据序列化为干净的可落盘对象。
 * @param todoData 清单块结构化数据。
 * @returns 可直接提交保存的 `data` 对象。
 */
function serializeTodoBlockData(todoData: TodoBlockData): Record<string, unknown> {
  const cleanItems = todoData.items.map((todoItem) => {
    const out: Record<string, unknown> = {
      id: todoItem.id,
      text: todoItem.text,
      done: todoItem.done,
    };
    if (typeof todoItem.note === 'string' && todoItem.note.trim().length > 0) {
      out.note = todoItem.note.trim();
    }
    if (typeof todoItem.linkItemId === 'string' && todoItem.linkItemId.trim().length > 0) {
      out.linkItemId = todoItem.linkItemId.trim();
    }
    if (typeof todoItem.linkLabel === 'string' && todoItem.linkLabel.trim().length > 0) {
      out.linkLabel = todoItem.linkLabel.trim();
    }
    return out;
  });

  const payload: Record<string, unknown> = {
    items: cleanItems,
  };
  if (typeof todoData.title === 'string' && todoData.title.trim().length > 0) {
    payload.title = todoData.title.trim();
  }
  return payload;
}

/**
 * 块内互动清单块（`type: 'todo'`）组件：
 * - 顶部紧凑标题栏（可双击或点编辑改名）+ 实时完成进度数字与进度条；
 * - 每行支持圆圈即点即存勾选、主文字原地编辑、可选浅色备注、关联节点直达胶囊与悬停删除；
 * - 底部行内回车快速追加新检查项并立即落盘。
 * @param props 块渲染属性。
 * @returns 互动清单块元素。
 */
function TodoBlockView(props: BlockRendererProps): React.JSX.Element {
  const { block, onDirtyChange, onSaveBlock, onNavigateItem } = props;
  const [todoData, setTodoData] = React.useState<TodoBlockData>(() => parseTodoBlockData(block.data));
  const [editingTitle, setEditingTitle] = React.useState<boolean>(false);
  const [titleDraft, setTitleDraft] = React.useState<string>('');
  const [editingItemId, setEditingItemId] = React.useState<string | null>(null);
  const [itemTextDraft, setItemTextDraft] = React.useState<string>('');
  const [newItemDraft, setNewItemDraft] = React.useState<string>('');
  const [saveError, setSaveError] = React.useState<string>('');

  const todoDataRef = React.useRef<TodoBlockData>(todoData);
  todoDataRef.current = todoData;

  //M 外部同步更新块数据时刷新本地展示状态（编辑态除外）。
  React.useEffect(() => {
    if (editingTitle || editingItemId !== null) return;

    const refreshed = parseTodoBlockData(block.data);
    todoDataRef.current = refreshed;
    setTodoData(refreshed);
  }, [block.id, block.updatedAt, block.data, editingTitle, editingItemId]);

  /** 立即乐观更新本地状态并异步落盘。 */
  const persistTodoData = React.useCallback(
    (nextData: TodoBlockData): void => {
      todoDataRef.current = nextData;
      setTodoData(nextData);
      setSaveError('');
      void onSaveBlock(block.id, {
        type: 'todo',
        data: serializeTodoBlockData(nextData),
      }).catch(() => {
        setSaveError('清单保存失败，请重试');
      });
    },
    [block.id, onSaveBlock],
  );

  /** 进入标题编辑态。 */
  const handleStartEditTitle = (): void => {
    setTitleDraft(todoDataRef.current.title ?? '');
    setEditingTitle(true);
    onDirtyChange(true);
  };

  /** 提交标题修改并立即落盘。 */
  const handleCommitTitle = (): void => {
    setEditingTitle(false);
    onDirtyChange(false);
    const trimmedTitle = titleDraft.trim();
    const prevTitle = (todoDataRef.current.title ?? '').trim();
    if (trimmedTitle === prevTitle) return;

    const nextData: TodoBlockData = {
      title: trimmedTitle,
      items: todoDataRef.current.items,
    };
    persistTodoData(nextData);
  };

  /** 取消标题编辑。 */
  const handleCancelTitle = (): void => {
    setEditingTitle(false);
    onDirtyChange(false);
  };

  /** 切换单条检查项勾选态并立即落盘。 */
  const handleToggleItem = (targetId: string): void => {
    const nextItems = todoDataRef.current.items.map((todoItem) => {
      if (todoItem.id !== targetId) return todoItem;

      return { ...todoItem, done: !todoItem.done };
    });
    persistTodoData({ ...todoDataRef.current, items: nextItems });
  };

  /** 进入单条检查项主文字原地编辑。 */
  const handleStartEditItem = (todoItem: TodoBlockItem): void => {
    setEditingItemId(todoItem.id);
    setItemTextDraft(todoItem.text);
    onDirtyChange(true);
  };

  /** 提交单条检查项文字修改并落盘。 */
  const handleCommitItemText = (targetId: string): void => {
    setEditingItemId(null);
    onDirtyChange(false);
    const trimmedText = itemTextDraft.trim();
    if (trimmedText.length === 0) return;

    let changed = false;
    const nextItems = todoDataRef.current.items.map((todoItem) => {
      if (todoItem.id !== targetId) return todoItem;
      if (todoItem.text === trimmedText) return todoItem;

      changed = true;
      return { ...todoItem, text: trimmedText };
    });
    if (!changed) return;

    persistTodoData({ ...todoDataRef.current, items: nextItems });
  };

  /** 取消单条检查项编辑。 */
  const handleCancelItemEdit = (): void => {
    setEditingItemId(null);
    onDirtyChange(false);
  };

  /** 删除单条检查项并立即落盘。 */
  const handleDeleteItem = (targetId: string): void => {
    const nextItems = todoDataRef.current.items.filter((todoItem) => todoItem.id !== targetId);
    if (editingItemId === targetId) {
      setEditingItemId(null);
      onDirtyChange(false);
    }
    persistTodoData({ ...todoDataRef.current, items: nextItems });
  };

  /** 回车追加新检查项并立即落盘。 */
  const handleAddItemKeyDown = (keyboardEvent: React.KeyboardEvent<HTMLInputElement>): void => {
    if (keyboardEvent.key !== 'Enter' || keyboardEvent.nativeEvent.isComposing) return;

    keyboardEvent.preventDefault();
    const trimmedText = newItemDraft.trim();
    if (trimmedText.length === 0) return;

    const createdItem: TodoBlockItem = {
      id: generateCanvasElementId('todo'),
      text: trimmedText,
      done: false,
    };
    setNewItemDraft('');
    persistTodoData({
      ...todoDataRef.current,
      items: [...todoDataRef.current.items, createdItem],
    });
  };

  const totalCount = todoData.items.length;
  let doneCount = 0;
  for (const todoItem of todoData.items) {
    if (todoItem.done) {
      doneCount += 1;
    }
  }
  let progressPercent = 0;
  if (totalCount > 0) {
    progressPercent = Math.round((doneCount / totalCount) * 100);
  }
  let progressFillClassName = 'chk-todo-progress-fill';
  if (totalCount > 0 && doneCount === totalCount) {
    progressFillClassName = 'chk-todo-progress-fill is-complete';
  }
  let displayTitle = '检查清单';
  if (typeof todoData.title === 'string' && todoData.title.trim().length > 0) {
    displayTitle = todoData.title.trim();
  }

  return (
    <div className="chk-todo-block">
      <div className="chk-todo-head">
        <div className="chk-todo-title-area">
          {!editingTitle && (
            <>
              <span
                className="chk-todo-title"
                title="双击修改清单标题"
                onDoubleClick={handleStartEditTitle}
              >
                {displayTitle}
              </span>
              <button
                type="button"
                className="chk-todo-title-edit-btn"
                title="修改清单标题"
                onClick={handleStartEditTitle}
              >
                编辑标题
              </button>
            </>
          )}
          {editingTitle && (
            <input
              className="chk-todo-title-input"
              type="text"
              value={titleDraft}
              placeholder="输入清单标题…"
              autoFocus
              onChange={(changeEvent) => setTitleDraft(changeEvent.target.value)}
              onBlur={handleCommitTitle}
              onKeyDown={(keyboardEvent) => {
                if (keyboardEvent.key === 'Enter' && !keyboardEvent.nativeEvent.isComposing) {
                  keyboardEvent.preventDefault();
                  handleCommitTitle();
                  return;
                }
                if (keyboardEvent.key === 'Escape') {
                  keyboardEvent.preventDefault();
                  handleCancelTitle();
                }
              }}
            />
          )}
        </div>

        <div className="chk-todo-progress-wrap">
          <span className="chk-todo-progress-text">
            {doneCount} / {totalCount}
          </span>
          <div className="chk-todo-progress-track" aria-hidden="true">
            <div
              className={progressFillClassName}
              style={{ width: `${String(progressPercent)}%` }}
            />
          </div>
        </div>
      </div>

      {saveError.length > 0 && <div className="chk-todo-error">{saveError}</div>}

      <ul className="chk-todo-list">
        {todoData.items.map((todoItem) => {
          let rowClassName = 'chk-todo-row';
          let checkClassName = 'chk-todo-check';
          let checkAriaLabel = '标记完成';
          if (todoItem.done) {
            rowClassName = 'chk-todo-row is-done';
            checkClassName = 'chk-todo-check is-checked';
            checkAriaLabel = '取消完成';
          }
          const isEditingRow = editingItemId === todoItem.id;
          let linkPillText = '查看节点';
          if (typeof todoItem.linkLabel === 'string' && todoItem.linkLabel.trim().length > 0) {
            linkPillText = todoItem.linkLabel.trim();
          }

          return (
            <li key={todoItem.id} className={rowClassName}>
              <button
                type="button"
                className={checkClassName}
                aria-label={checkAriaLabel}
                onClick={(clickEvent) => {
                  clickEvent.stopPropagation();
                  handleToggleItem(todoItem.id);
                }}
              >
                {todoItem.done && (
                  <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true">
                    <path
                      d="M2.2 6.2L4.8 8.8L9.8 3.2"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </button>

              <div className="chk-todo-row-body">
                <div className="chk-todo-row-main">
                  {!isEditingRow && (
                    <span
                      className="chk-todo-text"
                      title="点击或双击原地编辑"
                      onClick={(clickEvent) => {
                        clickEvent.stopPropagation();
                        handleStartEditItem(todoItem);
                      }}
                      onDoubleClick={(dblEvent) => {
                        dblEvent.stopPropagation();
                        handleStartEditItem(todoItem);
                      }}
                    >
                      {todoItem.text}
                    </span>
                  )}
                  {isEditingRow && (
                    <input
                      className="chk-todo-inline-input"
                      type="text"
                      value={itemTextDraft}
                      autoFocus
                      onChange={(changeEvent) => setItemTextDraft(changeEvent.target.value)}
                      onBlur={() => handleCommitItemText(todoItem.id)}
                      onKeyDown={(keyboardEvent) => {
                        if (keyboardEvent.key === 'Enter' && !keyboardEvent.nativeEvent.isComposing) {
                          keyboardEvent.preventDefault();
                          handleCommitItemText(todoItem.id);
                          return;
                        }
                        if (keyboardEvent.key === 'Escape') {
                          keyboardEvent.preventDefault();
                          handleCancelItemEdit();
                        }
                      }}
                    />
                  )}
                  {typeof todoItem.linkItemId === 'string' && todoItem.linkItemId.length > 0 && (
                    <button
                      type="button"
                      className="chk-todo-link-pill"
                      title={`跳转到节点：${todoItem.linkItemId}`}
                      onClick={(clickEvent) => {
                        clickEvent.stopPropagation();
                        onNavigateItem(todoItem.linkItemId ?? '');
                      }}
                    >
                      ↗ {linkPillText}
                    </button>
                  )}
                </div>

                {typeof todoItem.note === 'string' && todoItem.note.length > 0 && (
                  <div className="chk-todo-note">{todoItem.note}</div>
                )}
              </div>

              <button
                type="button"
                className="chk-todo-del-btn"
                aria-label="删除检查项"
                title="删除此项"
                onClick={(clickEvent) => {
                  clickEvent.stopPropagation();
                  handleDeleteItem(todoItem.id);
                }}
              >
                ×
              </button>
            </li>
          );
        })}
      </ul>

      <div className="chk-todo-add-bar">
        <input
          className="chk-todo-add-input"
          type="text"
          placeholder="+ 添加检查项，回车新增..."
          value={newItemDraft}
          onChange={(changeEvent) => setNewItemDraft(changeEvent.target.value)}
          onKeyDown={handleAddItemKeyDown}
        />
      </div>
    </div>
  );
}

/** 架构图解组块默认中文状态标签查表。 */
const ARCH_STATUS_LABEL_MAP: Readonly<Record<ArchChunkStatus, string>> = {
  done: '已落盘',
  doing: '进行中',
  todo: '待办',
};

/** 架构图解新增组块默认序号标签表。 */
const ARCH_ORDER_TAG_PRESETS: readonly string[] = [
  '①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩',
];

/**
 * 解析未知架构图解组块状态值为合法枚举。
 * @param rawStatus 原始状态字段。
 * @returns 合法状态枚举或 undefined。
 */
function parseArchStatus(rawStatus: unknown): ArchChunkStatus | undefined {
  if (rawStatus === 'done') return 'done';
  if (rawStatus === 'doing') return 'doing';
  if (rawStatus === 'todo') return 'todo';

  return undefined;
}

/**
 * 读取未知字符串数组（过滤空白项）。
 * @param rawList 原始数组值。
 * @returns 清洗后的非空字符串数组。
 */
function parseCleanStringArray(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];

  const cleaned: string[] = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;

    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      cleaned.push(trimmed);
    }
  }
  return cleaned;
}

/**
 * 防御性解析架构图解块（`type: 'arch'`）结构化数据。
 * @param rawData 块 `data` 对象。
 * @returns 规范化后的架构图解数据。
 */
function parseArchBlockData(rawData: Record<string, unknown> | undefined): ArchBlockData {
  let titleText = '';
  if (typeof rawData?.title === 'string') {
    titleText = rawData.title;
  }
  let subtitleText = '';
  if (typeof rawData?.subtitle === 'string') {
    subtitleText = rawData.subtitle;
  }
  let layoutMode: ArchBlockLayout = 'cards';
  if (rawData?.layout === 'pipeline') {
    layoutMode = 'pipeline';
  }

  const parsedConcepts: ArchConceptChip[] = [];
  if (Array.isArray(rawData?.concepts)) {
    for (let idx = 0; idx < rawData.concepts.length; idx += 1) {
      const candidate = rawData.concepts[idx];
      if (!isPlainRecord(candidate)) continue;

      let keyText = `概念 ${String(idx + 1)}`;
      if (typeof candidate.key === 'string' && candidate.key.trim().length > 0) {
        keyText = candidate.key.trim();
      }
      let conceptTitle = keyText;
      if (typeof candidate.title === 'string' && candidate.title.trim().length > 0) {
        conceptTitle = candidate.title.trim();
      }
      let summaryText = '';
      if (typeof candidate.summary === 'string') {
        summaryText = candidate.summary.trim();
      }
      const chipRecord: {
        key: string;
        title: string;
        summary: string;
        anchor?: string;
        linkItemId?: string;
      } = {
        key: keyText,
        title: conceptTitle,
        summary: summaryText,
      };
      if (typeof candidate.anchor === 'string' && candidate.anchor.trim().length > 0) {
        chipRecord.anchor = candidate.anchor.trim();
      }
      if (typeof candidate.linkItemId === 'string' && candidate.linkItemId.trim().length > 0) {
        chipRecord.linkItemId = candidate.linkItemId.trim();
      }
      parsedConcepts.push(chipRecord);
    }
  }

  const parsedChunks: ArchChunkCard[] = [];
  if (Array.isArray(rawData?.chunks)) {
    for (let idx = 0; idx < rawData.chunks.length; idx += 1) {
      const candidate = rawData.chunks[idx];
      if (!isPlainRecord(candidate)) continue;

      let chunkId = `arch_chunk_${String(idx + 1)}`;
      if (typeof candidate.id === 'string' && candidate.id.trim().length > 0) {
        chunkId = candidate.id.trim();
      }
      let orderTag = ARCH_ORDER_TAG_PRESETS[idx] ?? `#${String(idx + 1)}`;
      if (typeof candidate.orderTag === 'string' && candidate.orderTag.trim().length > 0) {
        orderTag = candidate.orderTag.trim();
      }
      let chunkTitle = `阶段 ${String(idx + 1)}`;
      if (typeof candidate.title === 'string' && candidate.title.trim().length > 0) {
        chunkTitle = candidate.title.trim();
      }
      let plainText = '';
      if (typeof candidate.plainText === 'string') {
        plainText = candidate.plainText.trim();
      }

      const chunkRecord: {
        id: string;
        orderTag: string;
        title: string;
        plainText: string;
        status?: ArchChunkStatus;
        statusLabel?: string;
        files?: string[];
        points?: string[];
        linkItemId?: string;
        linkLabel?: string;
      } = {
        id: chunkId,
        orderTag,
        title: chunkTitle,
        plainText,
      };

      const parsedStatus = parseArchStatus(candidate.status);
      if (parsedStatus !== undefined) {
        chunkRecord.status = parsedStatus;
      }
      if (typeof candidate.statusLabel === 'string' && candidate.statusLabel.trim().length > 0) {
        chunkRecord.statusLabel = candidate.statusLabel.trim();
      }
      const parsedFiles = parseCleanStringArray(candidate.files);
      if (parsedFiles.length > 0) {
        chunkRecord.files = parsedFiles;
      }
      const parsedPoints = parseCleanStringArray(candidate.points);
      if (parsedPoints.length > 0) {
        chunkRecord.points = parsedPoints;
      }
      if (typeof candidate.linkItemId === 'string' && candidate.linkItemId.trim().length > 0) {
        chunkRecord.linkItemId = candidate.linkItemId.trim();
      }
      if (typeof candidate.linkLabel === 'string' && candidate.linkLabel.trim().length > 0) {
        chunkRecord.linkLabel = candidate.linkLabel.trim();
      }
      parsedChunks.push(chunkRecord);
    }
  }

  const output: {
    title?: string;
    subtitle?: string;
    layout: ArchBlockLayout;
    concepts?: ArchConceptChip[];
    chunks: ArchChunkCard[];
  } = {
    layout: layoutMode,
    chunks: parsedChunks,
  };
  if (titleText.length > 0) {
    output.title = titleText;
  }
  if (subtitleText.length > 0) {
    output.subtitle = subtitleText;
  }
  if (parsedConcepts.length > 0) {
    output.concepts = parsedConcepts;
  }
  return output;
}

/**
 * 将架构图解块数据序列化为干净的可落盘对象。
 * @param archData 架构图解结构化数据。
 * @returns 可直接落盘的 `data` 对象。
 */
function serializeArchBlockData(archData: ArchBlockData): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    layout: archData.layout ?? 'cards',
    chunks: archData.chunks.map((chunk) => {
      const cleanChunk: Record<string, unknown> = {
        id: chunk.id,
        orderTag: chunk.orderTag,
        title: chunk.title,
        plainText: chunk.plainText,
      };
      if (chunk.status !== undefined) {
        cleanChunk.status = chunk.status;
      }
      if (typeof chunk.statusLabel === 'string' && chunk.statusLabel.trim().length > 0) {
        cleanChunk.statusLabel = chunk.statusLabel.trim();
      }
      if (Array.isArray(chunk.files) && chunk.files.length > 0) {
        cleanChunk.files = chunk.files;
      }
      if (Array.isArray(chunk.points) && chunk.points.length > 0) {
        cleanChunk.points = chunk.points;
      }
      if (typeof chunk.linkItemId === 'string' && chunk.linkItemId.trim().length > 0) {
        cleanChunk.linkItemId = chunk.linkItemId.trim();
      }
      if (typeof chunk.linkLabel === 'string' && chunk.linkLabel.trim().length > 0) {
        cleanChunk.linkLabel = chunk.linkLabel.trim();
      }
      return cleanChunk;
    }),
  };

  if (typeof archData.title === 'string' && archData.title.trim().length > 0) {
    payload.title = archData.title.trim();
  }
  if (typeof archData.subtitle === 'string' && archData.subtitle.trim().length > 0) {
    payload.subtitle = archData.subtitle.trim();
  }
  if (Array.isArray(archData.concepts) && archData.concepts.length > 0) {
    payload.concepts = archData.concepts;
  }
  return payload;
}

/**
 * 读取组块状态徽标文案与样式类。
 * @param chunk 架构组块卡片。
 * @returns 展示文案与附加样式类（无状态时返回 null）。
 */
function getArchChunkStatusBadge(chunk: ArchChunkCard): {
  readonly label: string;
  readonly className: string;
} | null {
  const statusKey = chunk.status;
  if (statusKey === undefined) {
    if (typeof chunk.statusLabel === 'string' && chunk.statusLabel.trim().length > 0) {
      return { label: chunk.statusLabel.trim(), className: 'chk-arch-status is-todo' };
    }
    return null;
  }

  let labelText = ARCH_STATUS_LABEL_MAP[statusKey];
  if (typeof chunk.statusLabel === 'string' && chunk.statusLabel.trim().length > 0) {
    labelText = chunk.statusLabel.trim();
  }
  return {
    label: labelText,
    className: `chk-arch-status is-${statusKey}`,
  };
}

/**
 * 复刻 `/arch` 的渐进披露互动架构图解块（`type: 'arch'`）组件：
 * - 顶部栏支持标题/副标题、卡片视角/链路视角切换与可视化表单/JSON 编辑器；
 * - 可选顶部原子概念签条，含 `linkItemId` 时一键直达对应节点；
 * - 卡片视角默认只展示一句话大白话，点击平滑展开核心要点、代码芯片与节点直达按钮；
 * - 链路视角以横向 `→` 步骤流呈现，点击步骤在下方互动面板高亮展开详情。
 * @param props 块渲染属性。
 * @returns 架构图解块元素。
 */
function ArchBlockView(props: BlockRendererProps): React.JSX.Element {
  const { block, onDirtyChange, onSaveBlock, onNavigateItem } = props;
  const [archData, setArchData] = React.useState<ArchBlockData>(() => parseArchBlockData(block.data));
  const [expandedCardIds, setExpandedCardIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [activePipelineId, setActivePipelineId] = React.useState<string | null>(
    () => parseArchBlockData(block.data).chunks[0]?.id ?? null,
  );
  const [editingArch, setEditingArch] = React.useState<boolean>(false);
  const [editorMode, setEditorMode] = React.useState<'form' | 'json'>('form');
  const [draftArch, setDraftArch] = React.useState<ArchBlockData>(archData);
  const [jsonDraft, setJsonDraft] = React.useState<string>('');
  const [editorError, setEditorError] = React.useState<string>('');
  const [savingArch, setSavingArch] = React.useState<boolean>(false);

  //M 外部数据刷新时同步展示态（编辑态不覆盖未保存草稿）。
  React.useEffect(() => {
    if (editingArch) return;

    const refreshed = parseArchBlockData(block.data);
    setArchData(refreshed);
    setActivePipelineId((prevId) => {
      const stillExists = refreshed.chunks.some((chunk) => chunk.id === prevId);
      if (stillExists) return prevId;

      return refreshed.chunks[0]?.id ?? null;
    });
  }, [block.id, block.updatedAt, block.data, editingArch]);

  const activeLayout: ArchBlockLayout = archData.layout ?? 'cards';

  /** 切换卡片/链路视角并持久化偏好。 */
  const handleSwitchLayout = (nextLayout: ArchBlockLayout): void => {
    if (activeLayout === nextLayout) return;

    const nextData: ArchBlockData = { ...archData, layout: nextLayout };
    setArchData(nextData);
    if (nextLayout === 'pipeline' && activePipelineId === null) {
      setActivePipelineId(nextData.chunks[0]?.id ?? null);
    }
    void onSaveBlock(block.id, {
      type: 'arch',
      data: serializeArchBlockData(nextData),
    });
  };

  /** 卡片视角下切换单张卡片展开/收起。 */
  const handleToggleCardExpand = (chunkId: string): void => {
    setExpandedCardIds((prevSet) => {
      const nextSet = new Set(prevSet);
      if (nextSet.has(chunkId)) {
        nextSet.delete(chunkId);
        return nextSet;
      }
      nextSet.add(chunkId);
      return nextSet;
    });
  };

  /** 打开架构图解编辑器。 */
  const handleOpenEditor = (): void => {
    setDraftArch(archData);
    setJsonDraft(JSON.stringify(serializeArchBlockData(archData), null, 2));
    setEditorMode('form');
    setEditorError('');
    setEditingArch(true);
    onDirtyChange(true);
  };

  /** 取消编辑并退出。 */
  const handleCancelEditor = (): void => {
    setEditingArch(false);
    setEditorError('');
    onDirtyChange(false);
  };

  /** 在表单编辑器与 JSON 编辑器之间同步切换。 */
  const handleSwitchEditorMode = (targetMode: 'form' | 'json'): void => {
    if (editorMode === targetMode) return;

    setEditorError('');
    if (targetMode === 'json') {
      setJsonDraft(JSON.stringify(serializeArchBlockData(draftArch), null, 2));
      setEditorMode('json');
      return;
    }

    let parsedObj: unknown;
    try {
      parsedObj = JSON.parse(jsonDraft);
    } catch {
      setEditorError('JSON 格式无效，修复后才能切回表单模式');
      return;
    }
    if (!isPlainRecord(parsedObj)) {
      setEditorError('顶层必须为 JSON 对象（{ ... }）');
      return;
    }
    setDraftArch(parseArchBlockData(parsedObj));
    setEditorMode('form');
  };

  /** 更新草稿中单个组块字段。 */
  const handleUpdateDraftChunk = (
    chunkId: string,
    patch: Partial<ArchChunkCard>,
  ): void => {
    setDraftArch((prev) => ({
      ...prev,
      chunks: prev.chunks.map((chunk) => {
        if (chunk.id !== chunkId) return chunk;

        return { ...chunk, ...patch };
      }),
    }));
  };

  /** 在表单编辑器中追加新组块。 */
  const handleAddDraftChunk = (): void => {
    setDraftArch((prev) => {
      const nextIndex = prev.chunks.length;
      const nextOrderTag = ARCH_ORDER_TAG_PRESETS[nextIndex] ?? `#${String(nextIndex + 1)}`;
      const createdChunk: ArchChunkCard = {
        id: generateCanvasElementId('arch'),
        orderTag: nextOrderTag,
        title: `新步骤 ${String(nextIndex + 1)}`,
        plainText: '用一句大白话说明这个环节做什么。',
        status: 'todo',
        statusLabel: '待办',
      };
      return { ...prev, chunks: [...prev.chunks, createdChunk] };
    });
  };

  /** 在表单编辑器中移除指定组块。 */
  const handleRemoveDraftChunk = (chunkId: string): void => {
    setDraftArch((prev) => ({
      ...prev,
      chunks: prev.chunks.filter((chunk) => chunk.id !== chunkId),
    }));
  };

  /** 保存图解修改并退出编辑态。 */
  const handleSaveArchEditor = async (): Promise<void> => {
    let finalData = draftArch;
    if (editorMode === 'json') {
      let parsedObj: unknown;
      try {
        parsedObj = JSON.parse(jsonDraft);
      } catch {
        setEditorError('JSON 格式无效，请检查括号与引号');
        return;
      }
      if (!isPlainRecord(parsedObj)) {
        setEditorError('顶层必须为 JSON 对象（{ ... }）');
        return;
      }
      finalData = parseArchBlockData(parsedObj);
    }

    setSavingArch(true);
    setEditorError('');
    try {
      const serialized = serializeArchBlockData(finalData);
      await onSaveBlock(block.id, { type: 'arch', data: serialized });
      const normalized = parseArchBlockData(serialized);
      setArchData(normalized);
      setActivePipelineId(normalized.chunks[0]?.id ?? null);
      setEditingArch(false);
      onDirtyChange(false);
    } catch {
      setEditorError('保存失败，请稍后重试');
    } finally {
      setSavingArch(false);
    }
  };

  const activePipelineChunk = archData.chunks.find((chunk) => chunk.id === activePipelineId)
    ?? archData.chunks[0];

  let cardsTabClass = 'chk-arch-seg-btn';
  let pipelineTabClass = 'chk-arch-seg-btn';
  if (activeLayout === 'cards') {
    cardsTabClass = 'chk-arch-seg-btn is-active';
  }
  if (activeLayout === 'pipeline') {
    pipelineTabClass = 'chk-arch-seg-btn is-active';
  }
  let formEditorTabClass = 'chk-arch-seg-btn';
  let jsonEditorTabClass = 'chk-arch-seg-btn';
  if (editorMode === 'form') {
    formEditorTabClass = 'chk-arch-seg-btn is-active';
  }
  if (editorMode === 'json') {
    jsonEditorTabClass = 'chk-arch-seg-btn is-active';
  }

  let displayHeading = '互动架构图解';
  if (typeof archData.title === 'string' && archData.title.trim().length > 0) {
    displayHeading = archData.title.trim();
  }

  return (
    <div className="chk-arch-block">
      <div className="chk-arch-head">
        <div className="chk-arch-title-group">
          <div className="chk-arch-title">{displayHeading}</div>
          {typeof archData.subtitle === 'string' && archData.subtitle.trim().length > 0 && (
            <div className="chk-arch-subtitle">{archData.subtitle.trim()}</div>
          )}
        </div>
        <div className="chk-arch-controls">
          {!editingArch && (
            <>
              <div className="chk-arch-seg" role="tablist" aria-label="架构图解视角切换">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeLayout === 'cards'}
                  className={cardsTabClass}
                  onClick={() => handleSwitchLayout('cards')}
                >
                  卡片视角
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeLayout === 'pipeline'}
                  className={pipelineTabClass}
                  onClick={() => handleSwitchLayout('pipeline')}
                >
                  链路视角
                </button>
              </div>
              <button
                type="button"
                className="chk-canvas-btn"
                onClick={handleOpenEditor}
              >
                编辑
              </button>
            </>
          )}
          {editingArch && (
            <>
              <button
                type="button"
                className="chk-canvas-btn is-primary"
                disabled={savingArch}
                onClick={() => {
                  void handleSaveArchEditor();
                }}
              >
                {savingArch && '保存中…'}
                {!savingArch && '保存'}
              </button>
              <button
                type="button"
                className="chk-canvas-btn"
                onClick={handleCancelEditor}
              >
                取消
              </button>
            </>
          )}
        </div>
      </div>

      {editingArch && (
        <div className="chk-arch-editor">
          <div className="chk-arch-editor-tabs">
            <button
              type="button"
              className={formEditorTabClass}
              onClick={() => handleSwitchEditorMode('form')}
            >
              表单编辑
            </button>
            <button
              type="button"
              className={jsonEditorTabClass}
              onClick={() => handleSwitchEditorMode('json')}
            >
              JSON 编辑
            </button>
          </div>

          {editorError.length > 0 && <div className="chk-custom-json-error">{editorError}</div>}

          {editorMode === 'json' && (
            <textarea
              className="chk-custom-json-textarea"
              rows={12}
              spellCheck={false}
              value={jsonDraft}
              onChange={(changeEvent) => setJsonDraft(changeEvent.target.value)}
            />
          )}

          {editorMode === 'form' && (
            <div className="chk-arch-form">
              <div className="chk-arch-form-meta">
                <input
                  className="chk-arch-input"
                  type="text"
                  placeholder="图解主标题"
                  value={draftArch.title ?? ''}
                  onChange={(changeEvent) =>
                    setDraftArch((prev) => ({ ...prev, title: changeEvent.target.value }))
                  }
                />
                <input
                  className="chk-arch-input"
                  type="text"
                  placeholder="副标题（一句话引导）"
                  value={draftArch.subtitle ?? ''}
                  onChange={(changeEvent) =>
                    setDraftArch((prev) => ({ ...prev, subtitle: changeEvent.target.value }))
                  }
                />
              </div>

              <div className="chk-arch-form-chunks">
                {draftArch.chunks.map((chunk) => {
                  const filesText = (chunk.files ?? []).join(', ');
                  const pointsText = (chunk.points ?? []).join('\n');
                  return (
                    <div key={chunk.id} className="chk-arch-form-card">
                      <div className="chk-arch-form-row">
                        <input
                          className="chk-arch-input is-tag"
                          type="text"
                          placeholder="①"
                          value={chunk.orderTag}
                          onChange={(changeEvent) =>
                            handleUpdateDraftChunk(chunk.id, { orderTag: changeEvent.target.value })
                          }
                        />
                        <input
                          className="chk-arch-input is-grow"
                          type="text"
                          placeholder="组块标题"
                          value={chunk.title}
                          onChange={(changeEvent) =>
                            handleUpdateDraftChunk(chunk.id, { title: changeEvent.target.value })
                          }
                        />
                        <select
                          className="chk-arch-select"
                          value={chunk.status ?? 'todo'}
                          onChange={(changeEvent) => {
                            const nextStatus = parseArchStatus(changeEvent.target.value) ?? 'todo';
                            handleUpdateDraftChunk(chunk.id, {
                              status: nextStatus,
                              statusLabel: ARCH_STATUS_LABEL_MAP[nextStatus],
                            });
                          }}
                        >
                          <option value="done">已落盘</option>
                          <option value="doing">进行中</option>
                          <option value="todo">待办</option>
                        </select>
                        <button
                          type="button"
                          className="chk-canvas-btn is-danger"
                          onClick={() => handleRemoveDraftChunk(chunk.id)}
                        >
                          删除
                        </button>
                      </div>

                      <input
                        className="chk-arch-input"
                        type="text"
                        placeholder="默认态唯一大白话说明"
                        value={chunk.plainText}
                        onChange={(changeEvent) =>
                          handleUpdateDraftChunk(chunk.id, { plainText: changeEvent.target.value })
                        }
                      />

                      <textarea
                        className="chk-arch-textarea"
                        rows={2}
                        placeholder="展开态核心要点（每行一条）"
                        value={pointsText}
                        onChange={(changeEvent) => {
                          const lines = changeEvent.target.value
                            .split('\n')
                            .map((line) => line.trim())
                            .filter((line) => line.length > 0);
                          handleUpdateDraftChunk(chunk.id, { points: lines });
                        }}
                      />

                      <div className="chk-arch-form-row">
                        <input
                          className="chk-arch-input is-grow"
                          type="text"
                          placeholder="代码文件路径（逗号分隔，如 src/Main.ts）"
                          value={filesText}
                          onChange={(changeEvent) => {
                            const parsedList = changeEvent.target.value
                              .split(',')
                              .map((part) => part.trim())
                              .filter((part) => part.length > 0);
                            handleUpdateDraftChunk(chunk.id, { files: parsedList });
                          }}
                        />
                        <input
                          className="chk-arch-input is-link-id"
                          type="text"
                          placeholder="直达节点 ID（可选）"
                          value={chunk.linkItemId ?? ''}
                          onChange={(changeEvent) =>
                            handleUpdateDraftChunk(chunk.id, { linkItemId: changeEvent.target.value })
                          }
                        />
                        <input
                          className="chk-arch-input is-link-label"
                          type="text"
                          placeholder="按钮文案（可选）"
                          value={chunk.linkLabel ?? ''}
                          onChange={(changeEvent) =>
                            handleUpdateDraftChunk(chunk.id, { linkLabel: changeEvent.target.value })
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="chk-arch-form-foot">
                <button
                  type="button"
                  className="chk-canvas-btn"
                  onClick={handleAddDraftChunk}
                >
                  + 新增组块卡片
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {!editingArch && (
        <>
          {Array.isArray(archData.concepts) && archData.concepts.length > 0 && (
            <div className="chk-arch-concepts" aria-label="核心原子概念">
              {archData.concepts.map((chip) => {
                const hasLink = typeof chip.linkItemId === 'string' && chip.linkItemId.length > 0;
                if (hasLink) {
                  return (
                    <button
                      key={`${chip.key}_${chip.title}`}
                      type="button"
                      className="chk-arch-concept-chip is-clickable"
                      title={`${chip.title}（点击跳转节点）`}
                      onClick={(clickEvent) => {
                        clickEvent.stopPropagation();
                        onNavigateItem(chip.linkItemId ?? '');
                      }}
                    >
                      <span className="chk-arch-concept-key">{chip.key}</span>
                      {chip.summary.length > 0 && (
                        <>
                          <span className="chk-arch-concept-dot" aria-hidden="true">·</span>
                          <span className="chk-arch-concept-summary">{chip.summary}</span>
                        </>
                      )}
                      <span className="chk-arch-concept-arrow" aria-hidden="true">↗</span>
                    </button>
                  );
                }
                return (
                  <span
                    key={`${chip.key}_${chip.title}`}
                    className="chk-arch-concept-chip"
                    title={chip.title}
                  >
                    <span className="chk-arch-concept-key">{chip.key}</span>
                    {chip.summary.length > 0 && (
                      <>
                        <span className="chk-arch-concept-dot" aria-hidden="true">·</span>
                        <span className="chk-arch-concept-summary">{chip.summary}</span>
                      </>
                    )}
                  </span>
                );
              })}
            </div>
          )}

          {archData.chunks.length === 0 && (
            <div className="chk-arch-empty">
              暂无架构组块，点击右上角「编辑」添加渐进披露卡片
            </div>
          )}

          {archData.chunks.length > 0 && activeLayout === 'cards' && (
            <div className="chk-arch-grid">
              {archData.chunks.map((chunk) => {
                const isCardExpanded = expandedCardIds.has(chunk.id);
                const statusBadge = getArchChunkStatusBadge(chunk);
                const hasPoints = Array.isArray(chunk.points) && chunk.points.length > 0;
                const hasFiles = Array.isArray(chunk.files) && chunk.files.length > 0;
                const hasLink = typeof chunk.linkItemId === 'string' && chunk.linkItemId.length > 0;
                let linkBtnLabel = '深入查看节点';
                if (typeof chunk.linkLabel === 'string' && chunk.linkLabel.trim().length > 0) {
                  linkBtnLabel = chunk.linkLabel.trim();
                }
                let cardClass = 'chk-arch-card';
                if (isCardExpanded) {
                  cardClass = 'chk-arch-card is-expanded';
                }
                if (chunk.status !== undefined) {
                  cardClass = `${cardClass} is-status-${chunk.status}`;
                }

                return (
                  <div
                    key={chunk.id}
                    className={cardClass}
                    role="button"
                    tabIndex={0}
                    aria-expanded={isCardExpanded}
                    onClick={() => handleToggleCardExpand(chunk.id)}
                    onKeyDown={(keyboardEvent) => {
                      if (keyboardEvent.key === 'Enter' || keyboardEvent.key === ' ') {
                        keyboardEvent.preventDefault();
                        handleToggleCardExpand(chunk.id);
                      }
                    }}
                  >
                    <div className="chk-arch-card-head">
                      <span className="chk-arch-order-tag">{chunk.orderTag}</span>
                      <span className="chk-arch-card-title">{chunk.title}</span>
                      {statusBadge !== null && (
                        <span className={statusBadge.className}>{statusBadge.label}</span>
                      )}
                    </div>

                    <p className="chk-arch-plain">{chunk.plainText}</p>

                    {isCardExpanded && (
                      <div
                        className="chk-arch-detail"
                        onClick={(clickEvent) => clickEvent.stopPropagation()}
                      >
                        {hasPoints && (
                          <ul className="chk-arch-points">
                            {(chunk.points ?? []).map((pointText, pointIdx) => (
                              <li key={`${chunk.id}_pt_${String(pointIdx)}`}>{pointText}</li>
                            ))}
                          </ul>
                        )}
                        {hasFiles && (
                          <div className="chk-arch-files">
                            {(chunk.files ?? []).map((filePath) => (
                              <code key={filePath} className="chk-arch-file-chip">
                                {filePath}
                              </code>
                            ))}
                          </div>
                        )}
                        {hasLink && (
                          <div className="chk-arch-jump-row">
                            <button
                              type="button"
                              className="chk-arch-jump-btn"
                              onClick={(clickEvent) => {
                                clickEvent.stopPropagation();
                                onNavigateItem(chunk.linkItemId ?? '');
                              }}
                            >
                              → {linkBtnLabel}
                            </button>
                          </div>
                        )}
                        {!hasPoints && !hasFiles && !hasLink && (
                          <div className="chk-arch-detail-empty">暂无更多展开详情</div>
                        )}
                      </div>
                    )}

                    <div className="chk-arch-card-foot">
                      <span className="chk-arch-toggle-hint">
                        {isCardExpanded && '收起详情 ▴'}
                        {!isCardExpanded && '展开详情 ▾'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {archData.chunks.length > 0 && activeLayout === 'pipeline' && (
            <div className="chk-arch-pipeline-wrap">
              <div className="chk-arch-pipeline-track" role="tablist" aria-label="架构主链路步骤">
                {archData.chunks.map((chunk, chunkIndex) => {
                  const isActiveStep = activePipelineChunk?.id === chunk.id;
                  const statusBadge = getArchChunkStatusBadge(chunk);
                  let stepClass = 'chk-arch-step';
                  if (isActiveStep) {
                    stepClass = 'chk-arch-step is-active';
                  }
                  if (chunk.status !== undefined) {
                    stepClass = `${stepClass} is-status-${chunk.status}`;
                  }

                  return (
                    <React.Fragment key={chunk.id}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={isActiveStep}
                        className={stepClass}
                        onClick={() => setActivePipelineId(chunk.id)}
                      >
                        <div className="chk-arch-step-top">
                          <span className="chk-arch-order-tag">{chunk.orderTag}</span>
                          {statusBadge !== null && (
                            <span className={statusBadge.className}>{statusBadge.label}</span>
                          )}
                        </div>
                        <div className="chk-arch-step-title">{chunk.title}</div>
                        <div className="chk-arch-step-plain">{chunk.plainText}</div>
                      </button>
                      {chunkIndex < archData.chunks.length - 1 && (
                        <span className="chk-arch-step-arrow" aria-hidden="true">→</span>
                      )}
                    </React.Fragment>
                  );
                })}
              </div>

              {activePipelineChunk !== undefined && (
                <div className="chk-arch-pipeline-panel">
                  <div className="chk-arch-panel-head">
                    <span className="chk-arch-order-tag">{activePipelineChunk.orderTag}</span>
                    <span className="chk-arch-panel-title">{activePipelineChunk.title}</span>
                    {(() => {
                      const panelBadge = getArchChunkStatusBadge(activePipelineChunk);
                      if (panelBadge === null) return null;

                      return <span className={panelBadge.className}>{panelBadge.label}</span>;
                    })()}
                  </div>

                  <p className="chk-arch-panel-plain">{activePipelineChunk.plainText}</p>

                  {Array.isArray(activePipelineChunk.points) && activePipelineChunk.points.length > 0 && (
                    <ul className="chk-arch-points">
                      {activePipelineChunk.points.map((pointText, pointIdx) => (
                        <li key={`${activePipelineChunk.id}_p_${String(pointIdx)}`}>{pointText}</li>
                      ))}
                    </ul>
                  )}

                  {Array.isArray(activePipelineChunk.files) && activePipelineChunk.files.length > 0 && (
                    <div className="chk-arch-files">
                      {activePipelineChunk.files.map((filePath) => (
                        <code key={filePath} className="chk-arch-file-chip">
                          {filePath}
                        </code>
                      ))}
                    </div>
                  )}

                  {typeof activePipelineChunk.linkItemId === 'string'
                    && activePipelineChunk.linkItemId.length > 0 && (
                    <div className="chk-arch-jump-row">
                      <button
                        type="button"
                        className="chk-arch-jump-btn"
                        onClick={() => onNavigateItem(activePipelineChunk.linkItemId ?? '')}
                      >
                        → {activePipelineChunk.linkLabel?.trim() || '深入查看节点'}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * 防御性解析独立图片块（`type: 'image'`）结构化数据。
 * @param rawData 块 `data` 对象。
 * @returns 规范化后的图片块数据。
 */
function parseImageBlockData(rawData: Record<string, unknown> | undefined): ImageBlockData {
  let urlText = '';
  if (typeof rawData?.url === 'string') {
    urlText = rawData.url.trim();
  }
  let captionText = '';
  if (typeof rawData?.caption === 'string') {
    captionText = rawData.caption;
  }
  let filenameText = '';
  if (typeof rawData?.filename === 'string') {
    filenameText = rawData.filename.trim();
  }
  return {
    url: urlText,
    caption: captionText,
    filename: filenameText,
  };
}

/**
 * 从拖拽或剪贴板 DataTransfer 中提取第一张受支持的图片文件。
 * @param dataTransfer 浏览器事件 DataTransfer 对象。
 * @returns 匹配的图片 File 或 null。
 */
function extractSupportedImageFile(dataTransfer: DataTransfer | null): File | null {
  if (dataTransfer === null) return null;

  if (dataTransfer.files !== undefined && dataTransfer.files.length > 0) {
    for (let idx = 0; idx < dataTransfer.files.length; idx += 1) {
      const candidate = dataTransfer.files[idx];
      if (candidate !== undefined && checklistImageMod.isSupportedChecklistImageMime(candidate.type)) {
        return candidate;
      }
    }
  }
  if (dataTransfer.items !== undefined && dataTransfer.items.length > 0) {
    for (let idx = 0; idx < dataTransfer.items.length; idx += 1) {
      const entry = dataTransfer.items[idx];
      if (entry === undefined || entry.kind !== 'file') continue;

      const fileObj = entry.getAsFile();
      if (fileObj !== null && checklistImageMod.isSupportedChecklistImageMime(fileObj.type)) {
        return fileObj;
      }
    }
  }
  return null;
}

/**
 * 独立图片块（`type: 'image'`）组件：
 * - 无图时展示清爽虚线上传/粘贴区（支持点击选图、拖拽图片文件与 Ctrl+V 粘贴截图）；
 * - 上传走 `uploadChecklistImage` 落盘后以 `ChecklistAuthImage` 渲染大图并原生支持点击全屏灯箱放大；
 * - 底部提供可选图片说明文字（caption，3 秒防抖自动落盘）与一键「更换图片」。
 * @param props 块渲染属性。
 * @returns 独立图片块元素。
 */
function ImageBlockView(props: BlockRendererProps): React.JSX.Element {
  const { block, onDirtyChange, onSaveBlock } = props;
  const [imageData, setImageData] = React.useState<ImageBlockData>(() => parseImageBlockData(block.data));
  const [captionDraft, setCaptionDraft] = React.useState<string>(
    () => parseImageBlockData(block.data).caption ?? '',
  );
  const [uploading, setUploading] = React.useState<boolean>(false);
  const [dragOver, setDragOver] = React.useState<boolean>(false);
  const [errorText, setErrorText] = React.useState<string>('');
  const [saveState, setSaveState] = React.useState<CanvasSaveState>('idle');

  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const captionTimerRef = React.useRef<number | null>(null);
  const captionDirtyRef = React.useRef<boolean>(false);
  const imageDataRef = React.useRef<ImageBlockData>(imageData);
  const captionDraftRef = React.useRef<string>(captionDraft);

  imageDataRef.current = imageData;
  captionDraftRef.current = captionDraft;

  /** 清理说明文字自动保存定时器。 */
  const clearCaptionTimer = React.useCallback((): void => {
    if (captionTimerRef.current !== null) {
      window.clearTimeout(captionTimerRef.current);
      captionTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    return () => {
      clearCaptionTimer();
    };
  }, [clearCaptionTimer]);

  //M 外部块数据刷新时同步展示（避免打断正在输入的说明文字）。
  React.useEffect(() => {
    if (captionDirtyRef.current) return;

    const refreshed = parseImageBlockData(block.data);
    imageDataRef.current = refreshed;
    setImageData(refreshed);
    const nextCaption = refreshed.caption ?? '';
    captionDraftRef.current = nextCaption;
    setCaptionDraft(nextCaption);
  }, [block.id, block.updatedAt, block.data]);

  /** 立即落盘图片块结构化数据。 */
  const persistImageData = React.useCallback(
    async (nextData: ImageBlockData): Promise<void> => {
      clearCaptionTimer();
      setSaveState('saving');
      setErrorText('');
      try {
        const payload: Record<string, unknown> = {
          url: nextData.url,
          caption: nextData.caption ?? '',
          filename: nextData.filename ?? '',
        };
        await onSaveBlock(block.id, { type: 'image', data: payload });
        imageDataRef.current = nextData;
        setImageData(nextData);
        captionDirtyRef.current = false;
        onDirtyChange(false);
        setSaveState('saved');
      } catch {
        setSaveState('error');
        setErrorText('保存图片块失败，请重试');
      }
    },
    [block.id, clearCaptionTimer, onDirtyChange, onSaveBlock],
  );

  /** 上传单张图片并立即落盘更新图片块。 */
  const handleUploadFile = React.useCallback(
    async (selectedFile: File): Promise<void> => {
      if (uploading) return;

      setUploading(true);
      setErrorText('');
      try {
        const uploaded = await checklistImageMod.uploadChecklistImage(selectedFile);
        const nextData: ImageBlockData = {
          url: uploaded.url,
          filename: uploaded.filename,
          caption: captionDraftRef.current,
        };
        await persistImageData(nextData);
      } catch (uploadError: unknown) {
        let message = '图片上传失败，请稍后重试';
        if (uploadError instanceof Error && uploadError.message.trim().length > 0) {
          message = uploadError.message;
        }
        setErrorText(message);
      } finally {
        setUploading(false);
      }
    },
    [persistImageData, uploading],
  );

  /** 处理隐藏文件选择框变更。 */
  const handleFileInputChange = (changeEvent: React.ChangeEvent<HTMLInputElement>): void => {
    const pickedFile = changeEvent.target.files?.[0];
    changeEvent.target.value = '';
    if (pickedFile === undefined) return;

    void handleUploadFile(pickedFile);
  };

  /** 处理拖拽释放图片上传。 */
  const handleDropImage = (dragEvent: React.DragEvent<HTMLDivElement>): void => {
    dragEvent.preventDefault();
    dragEvent.stopPropagation();
    setDragOver(false);
    const droppedFile = extractSupportedImageFile(dragEvent.dataTransfer);
    if (droppedFile === null) {
      setErrorText('请拖入 PNG、JPEG、WebP 或 GIF 图片文件');
      return;
    }
    void handleUploadFile(droppedFile);
  };

  /** 处理块内 Ctrl+V 粘贴截图。 */
  const handlePasteImage = (pasteEvent: React.ClipboardEvent<HTMLDivElement>): void => {
    const pastedFile = extractSupportedImageFile(pasteEvent.clipboardData);
    if (pastedFile === null) return;

    pasteEvent.preventDefault();
    pasteEvent.stopPropagation();
    void handleUploadFile(pastedFile);
  };

  /** 处理图片说明文字编辑（3 秒自动落盘）。 */
  const handleCaptionChange = (changeEvent: React.ChangeEvent<HTMLInputElement>): void => {
    const nextCaption = changeEvent.target.value;
    captionDraftRef.current = nextCaption;
    setCaptionDraft(nextCaption);
    captionDirtyRef.current = true;
    onDirtyChange(true);
    setSaveState('dirty');
    clearCaptionTimer();
    captionTimerRef.current = window.setTimeout(() => {
      void persistImageData({
        ...imageDataRef.current,
        caption: captionDraftRef.current,
      });
    }, CANVAS_AUTOSAVE_DELAY_MS);
  };

  /** 失焦或回车时立刻保存说明文字。 */
  const handleFlushCaption = (): void => {
    if (!captionDirtyRef.current) return;

    void persistImageData({
      ...imageDataRef.current,
      caption: captionDraftRef.current,
    });
  };

  const hasImage = imageData.url.length > 0;
  let dropzoneClass = 'chk-img-dropzone';
  if (dragOver) {
    dropzoneClass = 'chk-img-dropzone is-dragover';
  }
  let altText = '清单图片';
  if (captionDraft.trim().length > 0) {
    altText = captionDraft.trim();
  }
  if (altText === '清单图片' && typeof imageData.filename === 'string' && imageData.filename.length > 0) {
    altText = imageData.filename;
  }

  let statusLabel = '';
  if (saveState === 'dirty') {
    statusLabel = '3 秒后自动保存…';
  }
  if (saveState === 'saving') {
    statusLabel = '保存中…';
  }
  if (saveState === 'saved') {
    statusLabel = '已保存';
  }
  let displayFilename = '已上传图片';
  if (typeof imageData.filename === 'string' && imageData.filename.length > 0) {
    displayFilename = imageData.filename;
  }

  return (
    <div
      className="chk-img-block"
      tabIndex={0}
      onPaste={handlePasteImage}
      onDragOver={(dragEvent) => {
        dragEvent.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDropImage}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="chk-hidden-file-input"
        onChange={handleFileInputChange}
      />

      {!hasImage && (
        <div
          className={dropzoneClass}
          tabIndex={0}
          role="button"
          aria-label="上传或粘贴图片"
          onClick={() => {
            if (!uploading) {
              fileInputRef.current?.click();
            }
          }}
          onKeyDown={(keyboardEvent) => {
            if (keyboardEvent.key === 'Enter' || keyboardEvent.key === ' ') {
              keyboardEvent.preventDefault();
              fileInputRef.current?.click();
            }
          }}
        >
          <div className="chk-img-dropzone-icon" aria-hidden="true">🖼</div>
          <div className="chk-img-dropzone-title">
            {uploading && '正在上传图片…'}
            {!uploading && '点击选图、拖拽图片到此处，或按 Ctrl+V 粘贴截图'}
          </div>
          <div className="chk-img-dropzone-sub">支持 PNG / JPEG / WebP / GIF，上传后自动落盘并支持全屏灯箱查看</div>
          {!uploading && (
            <button
              type="button"
              className="chk-canvas-btn is-primary"
              onClick={(clickEvent) => {
                clickEvent.stopPropagation();
                fileInputRef.current?.click();
              }}
            >
              选择图片
            </button>
          )}
        </div>
      )}

      {hasImage && (
        <div className="chk-img-block-loaded">
          <div className="chk-img-block-bar">
            <span className="chk-img-block-filename">{displayFilename}</span>
            <div className="chk-img-block-bar-right">
              {statusLabel.length > 0 && <span className="chk-canvas-status">{statusLabel}</span>}
              <button
                type="button"
                className="chk-canvas-btn"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading && '上传中…'}
                {!uploading && '更换图片'}
              </button>
            </div>
          </div>

          <div className="chk-img-block-stage">
            <checklistImageMod.ChecklistAuthImage
              src={imageData.url}
              alt={altText}
              className="chk-img-block-photo"
            />
          </div>

          <div className="chk-img-block-caption-row">
            <input
              className="chk-img-block-caption-input"
              type="text"
              placeholder="添加图片说明文字（可选，3 秒自动保存）…"
              value={captionDraft}
              onChange={handleCaptionChange}
              onBlur={handleFlushCaption}
              onKeyDown={(keyboardEvent) => {
                if (keyboardEvent.key === 'Enter' && !keyboardEvent.nativeEvent.isComposing) {
                  keyboardEvent.preventDefault();
                  handleFlushCaption();
                }
              }}
            />
          </div>
        </div>
      )}

      {errorText.length > 0 && <div className="chk-img-block-error">{errorText}</div>}
    </div>
  );
}

/** 合法表格列宽白名单正则（仅允许 px / % / rem / em / ch 数值）。 */
const SAFE_TABLE_WIDTH_RE = /^\d+(?:\.\d+)?(?:px|%|rem|em|ch)$/u;

/** 表格单元格内部 Markdown 锚点链接正则（匹配 `[展示文案](#item:id)` 或 `[展示文案](checklist://id)`）。 */
const TABLE_MD_LINK_RE = /^\[([^\]\r\n]+)\]\((#item:[^)\s]+|checklist:\/\/[^)\s]+)\)/u;

/**
 * 校验并清洗可选表格列宽字符串。
 * @param rawWidth 原始列宽值。
 * @returns 合法列宽字符串或 undefined。
 */
function sanitizeTableColumnWidth(rawWidth: unknown): string | undefined {
  if (typeof rawWidth !== 'string') return undefined;

  const trimmed = rawWidth.trim();
  if (!SAFE_TABLE_WIDTH_RE.test(trimmed)) return undefined;

  return trimmed;
}

/**
 * 将任意单元格原始值安全规范化为展示字符串。
 * @param rawValue 原始单元格字段值。
 * @returns 字符串形式值。
 */
function stringifyTableCellValue(rawValue: unknown): string {
  if (typeof rawValue === 'string') return rawValue;
  if (typeof rawValue === 'number' || typeof rawValue === 'boolean') return String(rawValue);
  if (rawValue === null || rawValue === undefined) return '';

  try {
    return JSON.stringify(rawValue);
  } catch {
    return '';
  }
}

/**
 * 从块持久化 `data` 防御性解析结构化表格载荷（兼容缺省列定义自动从行键推导）。
 * @param rawData 表格块 `data` 对象。
 * @returns 规范化后的 `TableBlockData`。
 */
function parseTableBlockData(rawData: Record<string, unknown> | undefined): TableBlockData {
  let title: string | undefined;
  if (typeof rawData?.title === 'string' && rawData.title.trim().length > 0) {
    title = rawData.title.trim();
  }
  let subtitle: string | undefined;
  if (typeof rawData?.subtitle === 'string' && rawData.subtitle.trim().length > 0) {
    subtitle = rawData.subtitle.trim();
  }

  const columns: TableBlockColumn[] = [];
  const usedColumnKeys = new Set<string>();
  const rawColumns = rawData?.columns;
  if (Array.isArray(rawColumns)) {
    for (let idx = 0; idx < rawColumns.length; idx += 1) {
      const candidate = rawColumns[idx];
      if (!isPlainRecord(candidate)) continue;

      let colKey = `col_${String(idx + 1)}`;
      if (typeof candidate.key === 'string' && candidate.key.trim().length > 0) {
        colKey = candidate.key.trim();
      }
      if (usedColumnKeys.has(colKey)) {
        colKey = `${colKey}_${String(idx + 1)}`;
      }
      usedColumnKeys.add(colKey);

      let colLabel = colKey;
      if (typeof candidate.label === 'string' && candidate.label.trim().length > 0) {
        colLabel = candidate.label.trim();
      }
      const colWidth = sanitizeTableColumnWidth(candidate.width);
      let parsedCol: TableBlockColumn = { key: colKey, label: colLabel };
      if (colWidth !== undefined) {
        parsedCol = { key: colKey, label: colLabel, width: colWidth };
      }
      columns.push(parsedCol);
    }
  }

  const rows: Array<Record<string, string>> = [];
  const rawRows = rawData?.rows;
  if (Array.isArray(rawRows)) {
    for (const candidateRow of rawRows) {
      if (!isPlainRecord(candidateRow)) continue;

      const normalizedRow: Record<string, string> = {};
      for (const [cellKey, cellValue] of Object.entries(candidateRow)) {
        normalizedRow[cellKey] = stringifyTableCellValue(cellValue);
        if (columns.length === 0 && !usedColumnKeys.has(cellKey)) {
          usedColumnKeys.add(cellKey);
        }
      }
      rows.push(normalizedRow);
    }
  }

  //M 若未显式声明 columns 但存在行数据，自动按出现顺序推导列定义。
  if (columns.length === 0 && usedColumnKeys.size > 0) {
    for (const inferredKey of usedColumnKeys) {
      columns.push({ key: inferredKey, label: inferredKey });
    }
  }

  return {
    title,
    subtitle,
    columns,
    rows,
  };
}

/**
 * 将表格块状态序列化为干净可落盘的 JSON 对象。
 * @param tableData 当前表格数据。
 * @returns 可直接持久化保存的 `data` 对象。
 */
function serializeTableBlockData(tableData: TableBlockData): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  if (typeof tableData.title === 'string' && tableData.title.trim().length > 0) {
    output.title = tableData.title.trim();
  }
  if (typeof tableData.subtitle === 'string' && tableData.subtitle.trim().length > 0) {
    output.subtitle = tableData.subtitle.trim();
  }

  const cleanColumns: Array<Record<string, unknown>> = [];
  for (const col of tableData.columns) {
    const colObj: Record<string, unknown> = {
      key: col.key,
      label: col.label,
    };
    const cleanWidth = sanitizeTableColumnWidth(col.width);
    if (cleanWidth !== undefined) {
      colObj.width = cleanWidth;
    }
    cleanColumns.push(colObj);
  }
  output.columns = cleanColumns;

  const cleanRows: Array<Record<string, string>> = [];
  for (const row of tableData.rows) {
    const rowObj: Record<string, string> = {};
    for (const col of tableData.columns) {
      rowObj[col.key] = row[col.key] ?? '';
    }
    cleanRows.push(rowObj);
  }
  output.rows = cleanRows;
  return output;
}

/**
 * 解码表格单元格内部链接的目标节点 ID（支持 `#item:` 与 `checklist://` 前缀）。
 * @param rawHref 原始内部链接 href。
 * @returns 解码后的目标标识或 null。
 */
function decodeTableLinkTarget(rawHref: string): string | null {
  let encodedTarget = '';
  if (rawHref.startsWith('#item:')) {
    encodedTarget = rawHref.slice('#item:'.length);
  }
  if (rawHref.startsWith('checklist://')) {
    encodedTarget = rawHref.slice('checklist://'.length);
  }
  if (encodedTarget.length === 0) return null;

  try {
    const decoded = decodeURIComponent(encodedTarget).trim();
    if (decoded.length > 0) return decoded;
  } catch {
    const fallbackTrimmed = encodedTarget.trim();
    if (fallbackTrimmed.length > 0) return fallbackTrimmed;
  }
  return null;
}

/**
 * 渲染表格单元格富文本内容：自动高亮行内反引号 `` `code` ``，并将 `[文字](#item:id)` 与 `[[节点名]]` 渲染为可点跳转链接。
 * @param rawText 单元格原始文本。
 * @param onNavigateItem 清单节点跳转回调。
 * @returns React 内联节点数组。
 */
function renderTableCellInline(
  rawText: string,
  onNavigateItem: (rawTarget: string) => void,
): React.ReactNode {
  if (rawText.length === 0) {
    return <span className="chk-table-empty-cell">—</span>;
  }

  const fragments: React.ReactNode[] = [];
  let cursor = 0;
  let plainStart = 0;
  let tokenIndex = 0;
  const totalLen = rawText.length;

  /** 将尚未刷出的纯文本切片追加到输出数组。 */
  const flushPlainSegment = (endIndex: number): void => {
    if (endIndex <= plainStart) return;

    fragments.push(
      <React.Fragment key={`txt_${String(tokenIndex)}`}>
        {rawText.slice(plainStart, endIndex)}
      </React.Fragment>,
    );
    tokenIndex += 1;
  };

  while (cursor < totalLen) {
    const currentChar = rawText[cursor];

    //M 1. 优先识别行内反引号代码片段（代码内部不解析双链）。
    if (currentChar === '`') {
      let tickCount = 0;
      while (cursor + tickCount < totalLen && rawText[cursor + tickCount] === '`') {
        tickCount += 1;
      }
      const closingTicks = '`'.repeat(tickCount);
      const closeIndex = rawText.indexOf(closingTicks, cursor + tickCount);
      if (closeIndex > cursor + tickCount) {
        flushPlainSegment(cursor);
        const codeText = rawText.slice(cursor + tickCount, closeIndex);
        fragments.push(
          <code key={`code_${String(tokenIndex)}`} className="chk-table-inline-code">
            {codeText}
          </code>,
        );
        tokenIndex += 1;
        cursor = closeIndex + tickCount;
        plainStart = cursor;
        continue;
      }
      cursor += tickCount;
      continue;
    }

    //M 2. 识别 Wiki 双链 `[[节点名]]` 或 `[[目标|展示文案]]`。
    if (currentChar === '[' && rawText[cursor + 1] === '[') {
      const closeBracketIdx = rawText.indexOf(']]', cursor + 2);
      if (closeBracketIdx > cursor + 2) {
        const innerRaw = rawText.slice(cursor + 2, closeBracketIdx);
        if (!innerRaw.includes('[') && !innerRaw.includes('\n')) {
          const pipeIndex = innerRaw.indexOf('|');
          let jumpTarget = innerRaw.trim();
          let displayLabel = jumpTarget;
          if (pipeIndex >= 0) {
            jumpTarget = innerRaw.slice(0, pipeIndex).trim();
            const customLabel = innerRaw.slice(pipeIndex + 1).trim();
            if (customLabel.length > 0) {
              displayLabel = customLabel;
            }
          }
          if (jumpTarget.length > 0) {
            flushPlainSegment(cursor);
            const capturedTarget = jumpTarget;
            fragments.push(
              <a
                key={`wiki_${String(tokenIndex)}`}
                href={`#item:${encodeURIComponent(capturedTarget)}`}
                className="chk-internal-link"
                title={`跳转到节点：${capturedTarget}`}
                onClick={(clickEvent) => {
                  clickEvent.preventDefault();
                  clickEvent.stopPropagation();
                  onNavigateItem(capturedTarget);
                }}
              >
                <span className="chk-internal-link-icon" aria-hidden="true">↗</span>
                <span>{displayLabel}</span>
              </a>,
            );
            tokenIndex += 1;
            cursor = closeBracketIdx + 2;
            plainStart = cursor;
            continue;
          }
        }
      }
    }

    //M 3. 识别 Markdown 内部锚点链接 `[文字](#item:<id>)` 或 `[文字](checklist://<id>)`。
    if (currentChar === '[') {
      const linkMatch = TABLE_MD_LINK_RE.exec(rawText.slice(cursor));
      if (linkMatch !== null && linkMatch[1] !== undefined && linkMatch[2] !== undefined) {
        const decodedTarget = decodeTableLinkTarget(linkMatch[2]);
        if (decodedTarget !== null) {
          flushPlainSegment(cursor);
          const linkLabel = linkMatch[1];
          const linkHref = linkMatch[2];
          fragments.push(
            <a
              key={`link_${String(tokenIndex)}`}
              href={linkHref}
              className="chk-internal-link"
              title={`跳转到节点：${decodedTarget}`}
              onClick={(clickEvent) => {
                clickEvent.preventDefault();
                clickEvent.stopPropagation();
                onNavigateItem(decodedTarget);
              }}
            >
              <span className="chk-internal-link-icon" aria-hidden="true">↗</span>
              <span>{linkLabel}</span>
            </a>,
          );
          tokenIndex += 1;
          cursor += linkMatch[0].length;
          plainStart = cursor;
          continue;
        }
      }
    }

    cursor += 1;
  }

  flushPlainSegment(totalLen);
  return fragments;
}

/**
 * 一等结构化表格块（`type: 'table'`）组件：
 * - 阅读态：全宽清爽表格 + 可选标题与行数徽标 + 斑马微弱底纹 + 行内 `` `code` `` 高亮 + 双链跳转；
 * - 编辑态：支持添加/删除行、添加/重命名/删除列、修改单元格与表标题、3 秒自动保存与保存退出。
 * @param props 块渲染属性。
 * @returns 表格块视图元素。
 */
function TableBlockView(props: BlockRendererProps): React.JSX.Element {
  const { block, autoEdit, onDirtyChange, onSaveBlock, onNavigateItem } = props;
  const [tableData, setTableData] = React.useState<TableBlockData>(() => parseTableBlockData(block.data));
  const [editingTable, setEditingTable] = React.useState<boolean>(() => autoEdit === true);
  const [saveState, setSaveState] = React.useState<CanvasSaveState>('idle');
  const [errorText, setErrorText] = React.useState<string>('');

  const tableDataRef = React.useRef<TableBlockData>(tableData);
  tableDataRef.current = tableData;
  const dirtyRef = React.useRef<boolean>(false);
  const autosaveTimerRef = React.useRef<number | null>(null);
  const prevAutoEditRef = React.useRef<boolean>(autoEdit === true);

  //M 响应外部吸顶条或追加视角触发的 autoEdit 上升沿，进入表格编辑态。
  React.useEffect(() => {
    const nextAutoEdit = autoEdit === true;
    if (nextAutoEdit && !prevAutoEditRef.current) {
      setEditingTable(true);
    }
    prevAutoEditRef.current = nextAutoEdit;
  }, [autoEdit]);

  /** 清理表格 3 秒防抖定时器。 */
  const clearAutosaveTimer = React.useCallback((): void => {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => {
    return () => {
      clearAutosaveTimer();
    };
  }, [clearAutosaveTimer]);

  //M 非编辑态且无本地未落盘草稿时，跟随外部块刷新同步。
  React.useEffect(() => {
    if (editingTable || dirtyRef.current) return;

    const refreshed = parseTableBlockData(block.data);
    tableDataRef.current = refreshed;
    setTableData(refreshed);
  }, [block.id, block.updatedAt, block.data, editingTable]);

  /** 立即落盘当前表格数据。 */
  const persistTableDataNow = React.useCallback(
    async (dataToPersist: TableBlockData): Promise<boolean> => {
      clearAutosaveTimer();
      setSaveState('saving');
      setErrorText('');
      try {
        const serializedPayload = serializeTableBlockData(dataToPersist);
        await onSaveBlock(block.id, { type: 'table', data: serializedPayload });
        dirtyRef.current = false;
        onDirtyChange(false);
        setSaveState('saved');
        return true;
      } catch {
        setSaveState('error');
        setErrorText('保存表格失败，请重试');
        return false;
      }
    },
    [block.id, clearAutosaveTimer, onDirtyChange, onSaveBlock],
  );

  /** 更新本地表格草稿并调度 3 秒自动落盘。 */
  const applyTableDraftChange = React.useCallback(
    (nextData: TableBlockData): void => {
      tableDataRef.current = nextData;
      setTableData(nextData);
      dirtyRef.current = true;
      onDirtyChange(true);
      setSaveState('dirty');
      setErrorText('');
      clearAutosaveTimer();
      autosaveTimerRef.current = window.setTimeout(() => {
        void persistTableDataNow(tableDataRef.current);
      }, CANVAS_AUTOSAVE_DELAY_MS);
    },
    [clearAutosaveTimer, onDirtyChange, persistTableDataNow],
  );

  /** 进入表格编辑态（若当前为空列则自动补 2 列方便直接录入）。 */
  const handleEnterEdit = (): void => {
    if (tableDataRef.current.columns.length === 0) {
      const seededData: TableBlockData = {
        ...tableDataRef.current,
        columns: [
          { key: 'col_1', label: '名称' },
          { key: 'col_2', label: '说明' },
        ],
      };
      tableDataRef.current = seededData;
      setTableData(seededData);
    }
    setSaveState('idle');
    setErrorText('');
    setEditingTable(true);
  };

  /** 保存并退出表格编辑态。 */
  const handleSaveAndExit = async (): Promise<void> => {
    if (dirtyRef.current) {
      const savedOk = await persistTableDataNow(tableDataRef.current);
      if (!savedOk) return;
    }
    clearAutosaveTimer();
    onDirtyChange(false);
    setEditingTable(false);
  };

  /** 取消表格编辑并回滚到最近一次已持久化数据。 */
  const handleCancelEdit = (): void => {
    clearAutosaveTimer();
    dirtyRef.current = false;
    onDirtyChange(false);
    const restored = parseTableBlockData(block.data);
    tableDataRef.current = restored;
    setTableData(restored);
    setSaveState('idle');
    setErrorText('');
    setEditingTable(false);
  };

  /** 修改表格主标题。 */
  const handleTitleChange = (changeEvent: React.ChangeEvent<HTMLInputElement>): void => {
    applyTableDraftChange({
      ...tableDataRef.current,
      title: changeEvent.target.value,
    });
  };

  /** 修改表格副标题。 */
  const handleSubtitleChange = (changeEvent: React.ChangeEvent<HTMLInputElement>): void => {
    applyTableDraftChange({
      ...tableDataRef.current,
      subtitle: changeEvent.target.value,
    });
  };

  /** 追加一列并为现有全部行初始化空值。 */
  const handleAddColumn = (): void => {
    const current = tableDataRef.current;
    const newColKey = generateCanvasElementId('col');
    const newColLabel = `列 ${String(current.columns.length + 1)}`;
    const nextColumns: TableBlockColumn[] = [
      ...current.columns,
      { key: newColKey, label: newColLabel },
    ];
    const nextRows = current.rows.map((rowRecord) => ({
      ...rowRecord,
      [newColKey]: '',
    }));
    applyTableDraftChange({
      ...current,
      columns: nextColumns,
      rows: nextRows,
    });
  };

  /** 重命名指定列的表头显示名。 */
  const handleRenameColumn = (colKey: string, nextLabel: string): void => {
    const current = tableDataRef.current;
    const nextColumns = current.columns.map((colItem) => {
      if (colItem.key !== colKey) return colItem;

      return { ...colItem, label: nextLabel };
    });
    applyTableDraftChange({
      ...current,
      columns: nextColumns,
    });
  };

  /** 删除指定列并同步剔除各行对应键（至少保留 1 列）。 */
  const handleDeleteColumn = (colKey: string): void => {
    const current = tableDataRef.current;
    if (current.columns.length <= 1) return;

    const nextColumns = current.columns.filter((colItem) => colItem.key !== colKey);
    const nextRows = current.rows.map((rowRecord) => {
      const clonedRow: Record<string, string> = {};
      for (const colItem of nextColumns) {
        clonedRow[colItem.key] = rowRecord[colItem.key] ?? '';
      }
      return clonedRow;
    });
    applyTableDraftChange({
      ...current,
      columns: nextColumns,
      rows: nextRows,
    });
  };

  /** 追加一行空记录。 */
  const handleAddRow = (): void => {
    const current = tableDataRef.current;
    let activeColumns = current.columns;
    if (activeColumns.length === 0) {
      activeColumns = [
        { key: 'col_1', label: '名称' },
        { key: 'col_2', label: '说明' },
      ];
    }
    const emptyRow: Record<string, string> = {};
    for (const colItem of activeColumns) {
      emptyRow[colItem.key] = '';
    }
    applyTableDraftChange({
      ...current,
      columns: activeColumns,
      rows: [...current.rows, emptyRow],
    });
  };

  /** 删除指定索引的数据行。 */
  const handleDeleteRow = (targetRowIdx: number): void => {
    const current = tableDataRef.current;
    const nextRows = current.rows.filter((_rowRecord, rowIdx) => rowIdx !== targetRowIdx);
    applyTableDraftChange({
      ...current,
      rows: nextRows,
    });
  };

  /** 修改指定单元格文本值。 */
  const handleCellChange = (targetRowIdx: number, colKey: string, nextValue: string): void => {
    const current = tableDataRef.current;
    const nextRows = current.rows.map((rowRecord, rowIdx) => {
      if (rowIdx !== targetRowIdx) return rowRecord;

      return { ...rowRecord, [colKey]: nextValue };
    });
    applyTableDraftChange({
      ...current,
      rows: nextRows,
    });
  };

  const rowCountLabel = `${String(tableData.rows.length)} 行`;
  const saveStatusText = getCanvasSaveStatusLabel(saveState);
  const canDeleteColumn = tableData.columns.length > 1;

  return (
    <div className="chk-table-block">
      {!editingTable && (
        <>
          <div className="chk-table-head">
            <div className="chk-table-head-left">
              {typeof tableData.title === 'string' && tableData.title.length > 0 && (
                <h4 className="chk-table-title">{tableData.title}</h4>
              )}
              <span className="chk-table-count-pill">{rowCountLabel}</span>
              {typeof tableData.subtitle === 'string' && tableData.subtitle.length > 0 && (
                <span className="chk-table-subtitle">
                  {renderTableCellInline(tableData.subtitle, onNavigateItem)}
                </span>
              )}
            </div>
            <div className="chk-table-head-right">
              <button
                type="button"
                className="chk-canvas-btn"
                onClick={handleEnterEdit}
              >
                编辑表格
              </button>
            </div>
          </div>

          {tableData.columns.length === 0 && (
            <div className="chk-table-empty">
              暂无表格数据，点击右上角「编辑表格」添加列与行
            </div>
          )}

          {tableData.columns.length > 0 && (
            <div className="chk-table-scroll">
              <table className="chk-table-grid">
                <thead>
                  <tr>
                    {tableData.columns.map((colItem) => {
                      const colStyle: React.CSSProperties = {};
                      if (typeof colItem.width === 'string' && colItem.width.length > 0) {
                        colStyle.width = colItem.width;
                      }
                      return (
                        <th key={colItem.key} style={colStyle}>
                          {colItem.label}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {tableData.rows.length === 0 && (
                    <tr className="chk-table-empty-row">
                      <td colSpan={tableData.columns.length}>
                        暂无数据行，点击右上角「编辑表格」添加记录
                      </td>
                    </tr>
                  )}
                  {tableData.rows.map((rowRecord, rowIdx) => (
                    <tr key={`row_${String(rowIdx)}`}>
                      {tableData.columns.map((colItem) => {
                        const cellText = rowRecord[colItem.key] ?? '';
                        return (
                          <td key={`${String(rowIdx)}_${colItem.key}`}>
                            {renderTableCellInline(cellText, onNavigateItem)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {editingTable && (
        <div className="chk-table-edit-wrap">
          <div className="chk-table-head is-editing">
            <div className="chk-table-edit-meta">
              <input
                className="chk-table-meta-input is-title"
                type="text"
                placeholder="表格标题（可选）"
                value={tableData.title ?? ''}
                onChange={handleTitleChange}
              />
              <input
                className="chk-table-meta-input is-subtitle"
                type="text"
                placeholder="副标题 / 补充说明（可选）"
                value={tableData.subtitle ?? ''}
                onChange={handleSubtitleChange}
              />
            </div>
            <div className="chk-table-head-right">
              {saveStatusText.length > 0 && (
                <span className="chk-canvas-status">{saveStatusText}</span>
              )}
              <button
                type="button"
                className="chk-canvas-btn"
                onClick={handleAddColumn}
              >
                + 添加列
              </button>
              <button
                type="button"
                className="chk-canvas-btn"
                onClick={handleAddRow}
              >
                + 添加行
              </button>
              <button
                type="button"
                className="chk-canvas-btn is-primary"
                disabled={saveState === 'saving'}
                onClick={() => {
                  void handleSaveAndExit();
                }}
              >
                保存并退出
              </button>
              <button
                type="button"
                className="chk-canvas-btn"
                onClick={handleCancelEdit}
              >
                取消
              </button>
            </div>
          </div>

          <div className="chk-table-scroll">
            <table className="chk-table-grid is-editing">
              <thead>
                <tr>
                  {tableData.columns.map((colItem) => (
                    <th key={colItem.key}>
                      <div className="chk-table-col-edit-head">
                        <input
                          className="chk-table-col-input"
                          type="text"
                          value={colItem.label}
                          placeholder="列名"
                          onChange={(changeEvent) => handleRenameColumn(colItem.key, changeEvent.target.value)}
                        />
                        <button
                          type="button"
                          className="chk-table-del-btn"
                          disabled={!canDeleteColumn}
                          title="删除此列"
                          aria-label={`删除列 ${colItem.label}`}
                          onClick={() => handleDeleteColumn(colItem.key)}
                        >
                          ×
                        </button>
                      </div>
                    </th>
                  ))}
                  <th className="chk-table-row-act-col" aria-label="行操作" />
                </tr>
              </thead>
              <tbody>
                {tableData.rows.map((rowRecord, rowIdx) => (
                  <tr key={`edit_row_${String(rowIdx)}`}>
                    {tableData.columns.map((colItem) => (
                      <td key={`edit_${String(rowIdx)}_${colItem.key}`}>
                        <input
                          className="chk-table-cell-input"
                          type="text"
                          value={rowRecord[colItem.key] ?? ''}
                          placeholder="支持 `code` 与 [[双链]]"
                          onChange={(changeEvent) => handleCellChange(rowIdx, colItem.key, changeEvent.target.value)}
                        />
                      </td>
                    ))}
                    <td className="chk-table-row-act-cell">
                      <button
                        type="button"
                        className="chk-table-del-btn"
                        title="删除此行"
                        aria-label={`删除第 ${String(rowIdx + 1)} 行`}
                        onClick={() => handleDeleteRow(rowIdx)}
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="chk-table-edit-foot">
            <button
              type="button"
              className="chk-table-add-row-foot-btn"
              onClick={handleAddRow}
            >
              + 添加一行
            </button>
            <span className="chk-table-edit-hint">
              支持 `反引号代码`、[文字](#item:ID) 与 [[节点名]] 双链 · 停手 3 秒自动保存
            </span>
          </div>

          {errorText.length > 0 && <div className="chk-table-error">{errorText}</div>}
        </div>
      )}
    </div>
  );
}

/**
 * 知识文档引用块（`type: 'kb_ref'`）安全卡片渲染与内联摘录编辑组件：
 * - 展示文档图标、标题、可选小节锚点、规范 URN 与说明文字；
 * - 严格校验 `docId` 合法性后生成 `../kb/?doc=...` 新标签页跳转按钮，杜绝 `javascript:` 与 XSS（零 `dangerouslySetInnerHTML`）。
 * @param props 块渲染属性。
 * @returns 知识文档引用卡片元素。
 */
function KbRefBlockView(props: BlockRendererProps): React.JSX.Element {
  const { block, onDirtyChange, onSaveBlock } = props;

  const rawData = block.data;
  let docId = '';
  let dataTitle = '';
  let headingAnchor = '';
  if (isPlainRecord(rawData)) {
    if (typeof rawData.docId === 'string') {
      docId = rawData.docId;
    }
    if (typeof rawData.title === 'string') {
      dataTitle = rawData.title.trim();
    }
    if (typeof rawData.headingAnchor === 'string') {
      headingAnchor = rawData.headingAnchor.trim().replace(/^#+/u, '').trim();
    }
  }

  const hasValidDocId = isSafeKbRefDocId(docId);
  const safeHref = buildSafeKbDocHref(docId, headingAnchor);
  let displayTitle = (block.title ?? '').trim();
  if (displayTitle.length === 0) {
    displayTitle = dataTitle;
  }
  if (displayTitle.length === 0) {
    if (hasValidDocId) {
      displayTitle = docId;
    }
    if (!hasValidDocId) {
      displayTitle = '未命名知识文档';
    }
  }
  let normalizedUrn = '';
  if (hasValidDocId) {
    normalizedUrn = `jimu://kb/${docId}`;
  }
  const excerptText = block.content.trim();

  const [editingMeta, setEditingMeta] = React.useState<boolean>(false);
  const [titleDraft, setTitleDraft] = React.useState<string>(displayTitle);
  const [anchorDraft, setAnchorDraft] = React.useState<string>(headingAnchor);
  const [noteDraft, setNoteDraft] = React.useState<string>(block.content);
  const [savingMeta, setSavingMeta] = React.useState<boolean>(false);
  const [metaError, setMetaError] = React.useState<string>('');

  /** 打开知识文档引用块的摘录与锚点编辑表单。 */
  const handleStartMetaEdit = (): void => {
    setTitleDraft(displayTitle);
    setAnchorDraft(headingAnchor);
    setNoteDraft(block.content);
    setMetaError('');
    setEditingMeta(true);
    onDirtyChange(true);
  };

  /** 取消知识文档引用块编辑态。 */
  const handleCancelMetaEdit = (): void => {
    setEditingMeta(false);
    setMetaError('');
    onDirtyChange(false);
  };

  /** 校验并持久化知识文档引用块的标题、锚点与摘录说明。 */
  const handleSaveMeta = async (): Promise<void> => {
    if (!hasValidDocId) {
      setMetaError('当前文档 ID 格式不合法，无法保存');
      return;
    }
    const cleanTitle = titleDraft.trim();
    const cleanAnchor = anchorDraft.trim().replace(/^#+/u, '').trim();
    if (cleanAnchor.length > 128 || hasKbRefControlChars(cleanAnchor)) {
      setMetaError('小节锚点不能超过 128 个字符且不能含控制字符');
      return;
    }

    setSavingMeta(true);
    setMetaError('');
    try {
      const nextData = createInitialKbRefData({
        docId,
        title: cleanTitle,
        headingAnchor: cleanAnchor,
      });
      await onSaveBlock(block.id, {
        type: 'kb_ref',
        title: cleanTitle,
        content: noteDraft.trim(),
        data: nextData,
      });
      setEditingMeta(false);
      onDirtyChange(false);
    } catch {
      setMetaError('保存失败，请稍后重试');
    } finally {
      setSavingMeta(false);
    }
  };

  return (
    <div className="chk-kbref-card">
      <div className="chk-kbref-header">
        <div className="chk-kbref-main">
          <span className="chk-kbref-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="16" y1="13" x2="8" y2="13" />
              <line x1="16" y1="17" x2="8" y2="17" />
              <polyline points="10 9 9 9 8 9" />
            </svg>
          </span>
          <div className="chk-kbref-meta">
            <div className="chk-kbref-title-row">
              <span className="chk-kbref-title">{displayTitle}</span>
              {headingAnchor.length > 0 && (
                <span className="chk-kbref-anchor" title="目标小节锚点">
                  #{headingAnchor}
                </span>
              )}
            </div>
            <div className="chk-kbref-subrow">
              {hasValidDocId && (
                <span className="chk-kbref-urn" title="三栏知识实体 URN">
                  {normalizedUrn}
                </span>
              )}
              {!hasValidDocId && (
                <span className="chk-kbref-invalid-badge">文档 ID 格式非法，已拦截跳转</span>
              )}
            </div>
          </div>
        </div>
        <div className="chk-kbref-actions">
          {!editingMeta && hasValidDocId && (
            <button type="button" className="chk-canvas-btn" onClick={handleStartMetaEdit}>
              编辑摘录
            </button>
          )}
          {safeHref !== null && (
            <a
              className="chk-kbref-open-btn"
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
            >
              打开知识文档 ↗
            </a>
          )}
        </div>
      </div>

      {!editingMeta && excerptText.length > 0 && (
        <p className="chk-kbref-excerpt">{excerptText}</p>
      )}

      {editingMeta && (
        <div className="chk-kbref-editor">
          <div className="chk-kbref-editor-grid">
            <label className="chk-kbref-field">
              <span>文档标题</span>
              <input
                type="text"
                className="chk-kbref-input"
                value={titleDraft}
                maxLength={160}
                placeholder="输入知识文档展示标题"
                onChange={(changeEvent) => setTitleDraft(changeEvent.target.value)}
              />
            </label>
            <label className="chk-kbref-field">
              <span>小节锚点（可选）</span>
              <input
                type="text"
                className="chk-kbref-input"
                value={anchorDraft}
                maxLength={128}
                placeholder="如 sec-arch 或 架构概览"
                onChange={(changeEvent) => setAnchorDraft(changeEvent.target.value)}
              />
            </label>
          </div>
          <label className="chk-kbref-field">
            <span>摘录 / 引用说明（可选）</span>
            <textarea
              className="chk-kbref-textarea"
              rows={3}
              value={noteDraft}
              placeholder="补充该文档与当前任务的关联说明或关键摘录…"
              onChange={(changeEvent) => setNoteDraft(changeEvent.target.value)}
            />
          </label>
          {metaError.length > 0 && <div className="chk-kbref-error">{metaError}</div>}
          <div className="chk-kbref-editor-actions">
            <button
              type="button"
              className="chk-canvas-btn is-primary"
              disabled={savingMeta}
              onClick={() => {
                void handleSaveMeta();
              }}
            >
              {savingMeta && '保存中…'}
              {!savingMeta && '保存更改'}
            </button>
            <button type="button" className="chk-canvas-btn" disabled={savingMeta} onClick={handleCancelMetaEdit}>
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 未注册扩展块（如 `custom:*`）的通用结构化 JSON 视图与编辑兜底组件。
 * @param props 块渲染属性。
 * @returns 结构化 JSON 预览与编辑元素。
 */
function CustomJsonBlockView(props: BlockRendererProps): React.JSX.Element {
  const { block, onDirtyChange, onSaveBlock } = props;
  const resolvedType = normalizeBlockType(block.type);
  const prettyJson = React.useMemo(() => JSON.stringify(block.data ?? {}, null, 2), [block.data]);

  const [editingJson, setEditingJson] = React.useState<boolean>(false);
  const [jsonDraft, setJsonDraft] = React.useState<string>(prettyJson);
  const [jsonError, setJsonError] = React.useState<string>('');
  const [savingJson, setSavingJson] = React.useState<boolean>(false);

  /** 进入结构化 JSON 编辑态。 */
  const handleStartJsonEdit = (): void => {
    setJsonDraft(prettyJson);
    setJsonError('');
    setEditingJson(true);
    onDirtyChange(true);
  };

  /** 取消结构化 JSON 编辑态。 */
  const handleCancelJsonEdit = (): void => {
    setEditingJson(false);
    setJsonError('');
    onDirtyChange(false);
  };

  /** 校验并落盘自定义组件 JSON 数据。 */
  const handleSaveJson = async (): Promise<void> => {
    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(jsonDraft);
    } catch {
      setJsonError('JSON 格式无效，请检查括号与引号');
      return;
    }
    if (!isPlainRecord(parsedValue)) {
      setJsonError('顶层数据必须为 JSON 对象（{ ... }）');
      return;
    }

    setSavingJson(true);
    setJsonError('');
    try {
      await onSaveBlock(block.id, { type: resolvedType, data: parsedValue });
      setEditingJson(false);
      onDirtyChange(false);
    } catch {
      setJsonError('保存失败，请稍后重试');
    } finally {
      setSavingJson(false);
    }
  };

  return (
    <div className="chk-custom-block">
      <div className="chk-custom-block-head">
        <span className="chk-custom-type-tag">组件类型：{resolvedType}</span>
        <div className="chk-custom-block-actions">
          {!editingJson && (
            <button type="button" className="chk-canvas-btn" onClick={handleStartJsonEdit}>
              编辑 JSON
            </button>
          )}
          {editingJson && (
            <>
              <button
                type="button"
                className="chk-canvas-btn is-primary"
                disabled={savingJson}
                onClick={() => {
                  void handleSaveJson();
                }}
              >
                {savingJson && '保存中…'}
                {!savingJson && '保存 JSON'}
              </button>
              <button type="button" className="chk-canvas-btn" onClick={handleCancelJsonEdit}>
                取消
              </button>
            </>
          )}
        </div>
      </div>

      {block.content.trim().length > 0 && (
        <div className="chk-custom-summary">{block.content}</div>
      )}

      {!editingJson && (
        <pre className="chk-custom-json-pre">{prettyJson}</pre>
      )}

      {editingJson && (
        <div className="chk-custom-json-editor-wrap">
          <textarea
            className="chk-custom-json-textarea"
            value={jsonDraft}
            rows={10}
            spellCheck={false}
            onChange={(changeEvent) => setJsonDraft(changeEvent.target.value)}
          />
          {jsonError.length > 0 && <div className="chk-custom-json-error">{jsonError}</div>}
        </div>
      )}
    </div>
  );
}

/** 动态块渲染器注册表（按规范化 type 存储）。 */
const blockRendererRegistry = new Map<string, BlockRendererSpec>();

/**
 * 动态注册或覆盖某类型块的渲染器定义。
 * @param blockType 块类型名（如 `markdown` / `flow` / `mindmap` / `custom:kanban`）。
 * @param rendererSpec 渲染器规格对象。
 */
export function registerBlockRenderer(blockType: string, rendererSpec: BlockRendererSpec): void {
  const normalizedType = normalizeBlockType(blockType);
  blockRendererRegistry.set(normalizedType, rendererSpec);
}

/**
 * 根据块类型解析对应的渲染器定义；未注册的扩展类型自动返回通用 JSON 兜底渲染器。
 * @param blockType 块类型字段（省略时默认 `'markdown'`）。
 * @returns 匹配的块渲染器规格对象。
 */
export function resolveBlockRenderer(blockType: string | undefined): BlockRendererSpec {
  const normalizedType = normalizeBlockType(blockType);
  const registeredSpec = blockRendererRegistry.get(normalizedType);
  if (registeredSpec !== undefined) return registeredSpec;

  return {
    type: normalizedType,
    label: '自定义',
    badgeClassName: 'is-custom',
    supportsMarkdownEdit: false,
    render: (renderProps) => <CustomJsonBlockView {...renderProps} />,
  };
}

//M 注册七大内置核心块类型：markdown（文本）、image（图片）、todo（清单）、table（表格）、arch（图解）、flow（画布）、mindmap（导图）。
registerBlockRenderer('markdown', {
  type: 'markdown',
  label: '文本',
  badgeClassName: 'is-markdown',
  supportsMarkdownEdit: true,
});

registerBlockRenderer('image', {
  type: 'image',
  label: '图片',
  badgeClassName: 'is-image',
  supportsMarkdownEdit: false,
  render: (renderProps) => <ImageBlockView {...renderProps} />,
});

registerBlockRenderer('todo', {
  type: 'todo',
  label: '清单',
  badgeClassName: 'is-todo',
  supportsMarkdownEdit: false,
  render: (renderProps) => <TodoBlockView {...renderProps} />,
});

registerBlockRenderer('table', {
  type: 'table',
  label: '表格',
  badgeClassName: 'is-table',
  supportsMarkdownEdit: false,
  render: (renderProps) => <TableBlockView {...renderProps} />,
});

registerBlockRenderer('arch', {
  type: 'arch',
  label: '图解',
  badgeClassName: 'is-arch',
  supportsMarkdownEdit: false,
  render: (renderProps) => <ArchBlockView {...renderProps} />,
});

registerBlockRenderer('flow', {
  type: 'flow',
  label: '画布',
  badgeClassName: 'is-flow',
  supportsMarkdownEdit: false,
  render: (renderProps) => <FlowBlockView {...renderProps} />,
});

registerBlockRenderer('mindmap', {
  type: 'mindmap',
  label: '导图',
  badgeClassName: 'is-mindmap',
  supportsMarkdownEdit: false,
  render: (renderProps) => <MindmapBlockView {...renderProps} />,
});

registerBlockRenderer('kb_ref', {
  type: 'kb_ref',
  label: '知识文档',
  badgeClassName: 'is-kb-ref',
  supportsMarkdownEdit: false,
  render: (renderProps) => <KbRefBlockView {...renderProps} />,
});
