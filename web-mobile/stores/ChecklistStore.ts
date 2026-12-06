/**
 * 积木 AI 独立手机端「工作清单」全局状态切片（Zustand 5）：
 * 1. 管理全量任务条目、当前详情页选中任务、状态/多标签/关键词筛选与全套增删改及进展记录块同步；
 * 2. 支持手机端首屏列表与全屏滑出详情编辑页联动；
 * 3. 调用方：web-mobile/App.tsx、web-mobile/views/checklist/*。
 */
import * as zustand from 'zustand';
import * as checklistApi from '../core/ChecklistApi.ts';
import * as logger from '../core/Logger.ts';
import type * as checklistTypes from '../types/ChecklistTypes.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as formatUtils from '../utils/FormatUtils.ts';

/** 工作清单接口失败时的默认中文兜底提示。 */
const CHECKLIST_ERR_FALLBACK = '工作清单请求失败，请稍后重试';

/** 手机端工作清单 Zustand 5 全局状态切片与动作契约。 */
export interface ChecklistStoreState {
  /** 从后端拉取的全量任务列表。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 当前全屏详情页选中的任务唯一标识（为空表示停留列表页）。 */
  readonly selectedItemId: string;
  /** 状态筛选激活项（默认 todo 未完成）。 */
  readonly statusFilter: checklistTypes.ChecklistStatusFilter;
  /** 标签栏当前选中的多选标签数组（交集过滤）。 */
  readonly selectedTags: readonly string[];
  /** 实时关键词搜索框文本。 */
  readonly searchKeyword: string;
  /** 是否正在从后端拉取任务列表。 */
  readonly loading: boolean;
  /** 最近一次列表拉取失败的中文错误提示文本。 */
  readonly errorMessage: string;
  /** 最近一次成功拉取全量列表的毫秒时间戳（0 表示尚未拉取）。 */
  readonly lastLoadedAt: number;
  /** 从后端加载全量工作清单任务列表。 */
  readonly loadItems: (input?: {
    /** 是否静默拉取。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 清空列表错误提示横幅。 */
  readonly clearError: () => void;
  /** 选中指定任务进入全屏详情编辑页。 */
  readonly selectItem: (input: {
    /** 目标任务唯一 ID。 */
    readonly itemId: string;
  }) => void;
  /** 退出全屏详情编辑页返回清单列表。 */
  readonly closeDetail: () => void;
  /** 切换任务完成状态筛选条件（未完成 / 全部 / 已完成）。 */
  readonly setStatusFilter: (input: {
    /** 目标状态筛选值。 */
    readonly status: checklistTypes.ChecklistStatusFilter;
  }) => void;
  /** 切换单个标签的多选筛选状态。 */
  readonly toggleTagFilter: (input: {
    /** 待切换的标签文本。 */
    readonly tag: string;
  }) => void;
  /** 更新实时搜索关键词。 */
  readonly setSearchKeyword: (input: {
    /** 最新搜索关键词文本。 */
    readonly keyword: string;
  }) => void;
  /** 一键重置搜索词、已选标签与状态筛选条件。 */
  readonly clearAllFilters: () => void;
  /** 创建新任务条目并同步本地列表（默认不强行跳入详情页以便顶部极速连录）。 */
  readonly createItem: (
    input: checklistTypes.CreateChecklistItemInput & {
      /** 创建后是否立即打开详情页（默认 false）。 */
      readonly openDetail?: boolean;
    },
  ) => Promise<checklistTypes.ChecklistItem>;
  /** 局部更新任务标题、正文、标签、完成状态或父任务归属。 */
  readonly updateItem: (
    input: checklistTypes.UpdateChecklistItemInput,
  ) => Promise<checklistTypes.ChecklistItem>;
  /** 一键切换任务完成勾选状态。 */
  readonly toggleItemDone: (input: {
    /** 目标任务 ID。 */
    readonly id: string;
    /** 目标完成勾选状态。 */
    readonly done: boolean;
  }) => Promise<checklistTypes.ChecklistItem>;
  /** 删除指定任务并在命中当前选中项时自动返回清单列表。 */
  readonly deleteItem: (input: {
    /** 待删除任务唯一 ID。 */
    readonly id: string;
  }) => Promise<void>;
  /** 为指定任务追加一条进展记录块。 */
  readonly addBlock: (
    input: checklistTypes.CreateChecklistBlockInput,
  ) => Promise<checklistTypes.ChecklistBlock>;
  /** 更新指定任务下的单条进展记录块。 */
  readonly updateBlock: (input: checklistTypes.UpdateChecklistBlockInput) => Promise<void>;
  /** 删除指定任务下的单条进展记录块。 */
  readonly deleteBlock: (input: checklistTypes.DeleteChecklistBlockInput) => Promise<void>;
}

/** 列表拉取请求自增序号，丢弃乱序慢响应防止旧数据覆盖新状态。 */
let checklistLoadSeq = 0;

/**
 * 在任务列表中原地替换已更新任务；若原列表不存在则前置插入（内部辅助）。
 * @param input 当前任务列表与最新任务对象。
 * @returns 新的不可变任务数组。
 */
function upsertItemInList(input: {
  /** 现有任务条目数组。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 最新返回的单条任务对象。 */
  readonly nextItem: checklistTypes.ChecklistItem;
}): readonly checklistTypes.ChecklistItem[] {
  const exists = input.items.some((item) => item.id === input.nextItem.id);
  if (exists) {
    return input.items.map((item) => {
      if (item.id === input.nextItem.id) return input.nextItem;

      return item;
    });
  }
  return [input.nextItem, ...input.items];
}

/**
 * 手机端工作清单全局 Zustand 5 Store 实例。
 * 调用方：web-mobile/views/checklist/*、web-mobile/App.tsx。
 */
export const useChecklistStore = zustand.create<ChecklistStoreState>((set, get) => ({
  items: [],
  selectedItemId: '',
  statusFilter: 'todo',
  selectedTags: [],
  searchKeyword: '',
  loading: false,
  errorMessage: '',
  lastLoadedAt: 0,

  /** 从后端拉取全量工作清单任务列表。 */
  async loadItems(input): Promise<void> {
    const silent = input !== undefined && input.silent === true;
    checklistLoadSeq += 1;
    const mySeq = checklistLoadSeq;

    if (!silent) {
      set({ loading: true, errorMessage: '' });
    }

    try {
      const res = await checklistApi.fetchChecklistItems({ status: 'all', silent });
      if (mySeq !== checklistLoadSeq) return;

      let nextSelectedId = get().selectedItemId;
      if (nextSelectedId.length > 0 && !res.items.some((item) => item.id === nextSelectedId)) {
        nextSelectedId = '';
      }

      set({
        items: res.items,
        selectedItemId: nextSelectedId,
        loading: false,
        errorMessage: '',
        lastLoadedAt: Date.now(),
      });
    } catch (err: unknown) {
      if (mySeq !== checklistLoadSeq) return;

      set({
        loading: false,
        errorMessage: errorUtils.extractErrorMessage({ err, fallback: CHECKLIST_ERR_FALLBACK }),
      });
    }
  },

  /** 手动关闭或清除列表加载错误横幅。 */
  clearError(): void {
    if (get().errorMessage.length === 0) return;

    set({ errorMessage: '' });
  },

  /** 选中目标任务展开全屏详情编辑页。 */
  selectItem(input): void {
    const cleanId = input.itemId.trim();
    if (cleanId === get().selectedItemId) return;

    set({ selectedItemId: cleanId });
  },

  /** 退出全屏任务详情编辑页。 */
  closeDetail(): void {
    if (get().selectedItemId.length === 0) return;

    set({ selectedItemId: '' });
  },

  /** 切换任务完成状态筛选条件（未完成 / 全部 / 已完成）。 */
  setStatusFilter(input): void {
    if (get().statusFilter === input.status) return;

    set({ statusFilter: input.status });
  },

  /** 切换单个标签的多选交集筛选状态。 */
  toggleTagFilter(input): void {
    const cleanTag = formatUtils.normalizeTagText({ raw: input.tag });
    if (cleanTag.length === 0) return;

    const currentTags = get().selectedTags;
    let nextTags: readonly string[] = [...currentTags, cleanTag];
    if (currentTags.includes(cleanTag)) {
      nextTags = currentTags.filter((item) => item !== cleanTag);
    }
    set({ selectedTags: nextTags });
  },

  /** 更新实时搜索框输入关键词。 */
  setSearchKeyword(input): void {
    if (get().searchKeyword === input.keyword) return;

    set({ searchKeyword: input.keyword });
  },

  /** 一键清空关键词、已选标签并将状态还原为默认未完成。 */
  clearAllFilters(): void {
    set({
      statusFilter: 'todo',
      selectedTags: [],
      searchKeyword: '',
    });
  },

  /** 创建新任务条目并自动置顶写入列表，同时记录低频显式动作日志。 */
  async createItem(input): Promise<checklistTypes.ChecklistItem> {
    const created = await checklistApi.createChecklistItem(input);
    const nextItems = upsertItemInList({
      items: get().items,
      nextItem: created,
    });
    let nextSelectedId = get().selectedItemId;
    if (input.openDetail === true) {
      nextSelectedId = created.id;
    }
    set({
      items: nextItems,
      selectedItemId: nextSelectedId,
      errorMessage: '',
    });
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileChecklistStore',
      target: 'createItem',
      reason: '用户在手机端新建工作清单任务',
      detail: `${created.id} · ${created.title}`,
    });
    return created;
  },

  /** 局部更新目标任务的标题、正文、标签、完成状态或父任务归属。 */
  async updateItem(input): Promise<checklistTypes.ChecklistItem> {
    const updated = await checklistApi.updateChecklistItem(input);
    const nextItems = upsertItemInList({
      items: get().items,
      nextItem: updated,
    });
    set({ items: nextItems });
    return updated;
  },

  /** 快捷切换单条任务的完成勾选状态。 */
  async toggleItemDone(input): Promise<checklistTypes.ChecklistItem> {
    return get().updateItem({ id: input.id, done: input.done });
  },

  /** 删除目标任务并在其为当前选中项时退出全屏详情页。 */
  async deleteItem(input): Promise<void> {
    await checklistApi.deleteChecklistItem({ id: input.id });
    const nextItems = get().items.filter((item) => item.id !== input.id);
    let nextSelectedId = get().selectedItemId;
    if (nextSelectedId === input.id) {
      nextSelectedId = '';
    }
    set({
      items: nextItems,
      selectedItemId: nextSelectedId,
    });
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileChecklistStore',
      target: 'deleteItem',
      reason: '用户在手机端删除工作清单任务',
      detail: input.id,
    });
  },

  /** 为目标任务追加一条进展记录块并同步本地缓存。 */
  async addBlock(input): Promise<checklistTypes.ChecklistBlock> {
    const res = await checklistApi.createChecklistBlock(input);
    let nextItems = get().items;
    if (res.item !== undefined && res.item.id.length > 0) {
      nextItems = upsertItemInList({ items: nextItems, nextItem: res.item });
    }
    if (res.item === undefined) {
      nextItems = nextItems.map((item) => {
        if (item.id !== input.itemId) return item;

        return {
          ...item,
          blocks: [...item.blocks, res.block],
          updatedAt: Date.now(),
        };
      });
    }
    set({ items: nextItems });
    logger.logLine({
      tag: 'ACTION',
      from: 'MobileChecklistStore',
      target: 'addBlock',
      reason: '用户在手机端为任务追加进展记录块',
      detail: input.itemId,
    });
    return res.block;
  },

  /** 编辑指定任务下的某条进展记录块正文并同步本地缓存。 */
  async updateBlock(input): Promise<void> {
    const res = await checklistApi.updateChecklistBlock(input);
    if (res.item !== undefined && res.item.id.length > 0) {
      set({ items: upsertItemInList({ items: get().items, nextItem: res.item }) });
      return;
    }
    const nextItems = get().items.map((item) => {
      if (item.id !== input.itemId) return item;

      const nextBlocks = item.blocks.map((blk) => {
        if (blk.id !== input.blockId) return blk;
        if (res.block !== undefined) return res.block;

        let nextTitle = blk.title;
        if (input.title !== undefined) {
          nextTitle = input.title.trim();
        }
        let nextContent = blk.content;
        if (input.content !== undefined) {
          nextContent = input.content;
        }
        return {
          ...blk,
          title: nextTitle,
          content: nextContent,
          updatedAt: Date.now(),
        };
      });
      return { ...item, blocks: nextBlocks, updatedAt: Date.now() };
    });
    set({ items: nextItems });
  },

  /** 删除指定任务下的某条进展记录块并同步本地列表。 */
  async deleteBlock(input): Promise<void> {
    const res = await checklistApi.deleteChecklistBlock(input);
    if (res.item !== undefined && res.item.id.length > 0) {
      set({ items: upsertItemInList({ items: get().items, nextItem: res.item }) });
      return;
    }
    const nextItems = get().items.map((item) => {
      if (item.id !== input.itemId) return item;

      return {
        ...item,
        blocks: item.blocks.filter((blk) => blk.id !== input.blockId),
        updatedAt: Date.now(),
      };
    });
    set({ items: nextItems });
  },
}));
