/**
 * 积木 AI 「工作清单 / 工作台」全局状态切片（Zustand 5）：
 * 1. 统一管理全量任务条目、当前选中任务、状态/多标签/关键词筛选条件与增删改及进展记录块同步；
 * 2. 彻底清除对 plugins/checklist 的反向依赖，改用 web/types/ 与 web/utils/ 公共原语；
 * 3. 调用方：ChecklistView.tsx、ChecklistSidebar.tsx、ChecklistBoard.tsx、
 *           ChecklistDetailPane.tsx、ChecklistBlockList.tsx、App.tsx。
 */
import * as zustand from 'zustand';
import * as checklistApi from '../core/ChecklistApi.ts';
import * as logger from '../core/Logger.ts';
import type * as checklistTypes from '../types/ChecklistTypes.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as formatUtils from '../utils/FormatUtils.ts';

/** 工作清单接口失败时的默认中文兜底提示。 */
const CHECKLIST_ERR_FALLBACK = '工作清单请求失败，请稍后重试';

/** 工作清单标签多选组合筛选逻辑（且 AND / 或 OR）。 */
export type ChecklistTagMatchMode = 'and' | 'or';

/** 工作清单 Zustand 5 全局状态切片与动作契约。 */
export interface ChecklistStoreState {
  /** 从后端拉取的全量任务列表（前端即时筛选与标签聚合的唯一数据源）。 */
  readonly items: readonly checklistTypes.ChecklistItem[];
  /** 当前右侧详情面板选中的任务唯一标识（为空表示关闭详情面板）。 */
  readonly selectedItemId: string;
  /** 左侧状态筛选当前激活项（默认展示 todo 未完成任务）。 */
  readonly statusFilter: checklistTypes.ChecklistStatusFilter;
  /** 左侧标签云当前已选中的标签数组。 */
  readonly selectedTags: readonly string[];
  /** 多标签组合筛选逻辑（默认 'and'，支持切换为 'or'）。 */
  readonly tagMatchMode: ChecklistTagMatchMode;
  /** 左侧实时关键词搜索框当前文本。 */
  readonly searchKeyword: string;
  /** 是否正在从后端拉取任务列表。 */
  readonly loading: boolean;
  /** 最近一次列表拉取失败的中文错误提示文本（局部增删改错误由调用方弹窗提示）。 */
  readonly errorMessage: string;
  /** 最近一次成功拉取全量列表的毫秒时间戳（0 表示尚未拉取）。 */
  readonly lastLoadedAt: number;
  /** 待自动聚焦「+ 添加子任务」输入框的目标父任务 ID。 */
  readonly subtaskFocusTargetId: string;
  /** 每次点击列表卡片「+ 子任务」递增的聚焦触发脉冲。 */
  readonly subtaskFocusTick: number;
  /** 从后端加载全量工作清单任务列表（调用方：ChecklistView、ChecklistBoard、App）。 */
  readonly loadItems: (input?: {
    /** 是否静默拉取（静默模式不显示加载态）。 */
    readonly silent?: boolean;
  }) => Promise<void>;
  /** 清空列表加载错误横幅提示（调用方：ChecklistBoard）。 */
  readonly clearError: () => void;
  /** 选中指定任务并在右侧详情面板展开编辑（调用方：ChecklistBoard）。 */
  readonly selectItem: (input: {
    /** 目标工作清单任务唯一 ID。 */
    readonly itemId: string;
  }) => void;
  /** 关闭右侧详情编辑面板（调用方：ChecklistDetailPane）。 */
  readonly closeDetail: () => void;
  /** 打开目标任务详情并请求聚焦其内嵌「+ 添加子任务」输入框（调用方：ChecklistBoard）。 */
  readonly requestSubtaskFocus: (input: {
    /** 目标父任务唯一 ID。 */
    readonly itemId: string;
  }) => void;
  /** 切换左侧任务完成状态筛选条件（调用方：ChecklistSidebar）。 */
  readonly setStatusFilter: (input: {
    /** 目标状态筛选值（todo / all / done）。 */
    readonly status: checklistTypes.ChecklistStatusFilter;
  }) => void;
  /** 点击切换单个标签的多选筛选状态（调用方：ChecklistSidebar、ChecklistBoard）。 */
  readonly toggleTagFilter: (input: {
    /** 待切换选中态的标签文本。 */
    readonly tag: string;
  }) => void;
  /** 切换或设置多标签组合筛选逻辑（且 AND / 或 OR）。 */
  readonly setTagMatchMode: (input: {
    /** 目标标签组合逻辑模式。 */
    readonly mode: ChecklistTagMatchMode;
  }) => void;
  /** 一键在「且（AND）」与「或（OR）」之间切换标签组合逻辑。 */
  readonly toggleTagMatchMode: () => void;
  /** 批量设置已选标签集合与可选标签组合逻辑（供自定义筛选卡片调用）。 */
  readonly applyTagFilter: (input: {
    /** 归一化后的目标标签数组。 */
    readonly tags: readonly string[];
    /** 可选同步更新的组合逻辑模式。 */
    readonly tagMode?: ChecklistTagMatchMode;
  }) => void;
  /** 更新左侧实时搜索关键词（调用方：ChecklistSidebar）。 */
  readonly setSearchKeyword: (input: {
    /** 最新关键词输入文本。 */
    readonly keyword: string;
  }) => void;
  /** 一键重置搜索词、已选标签并将状态还原为默认未完成（调用方：ChecklistSidebar、ChecklistBoard）。 */
  readonly clearAllFilters: () => void;
  /** 创建新任务并立即同步到本地列表与选中态（调用方：ChecklistBoard、ChecklistCreateModal）。 */
  readonly createItem: (
    input: checklistTypes.CreateChecklistItemInput,
  ) => Promise<checklistTypes.ChecklistItem>;
  /** 局部更新任务标题、正文、标签或状态（调用方：ChecklistDetailPane、ChecklistBoard）。 */
  readonly updateItem: (
    input: checklistTypes.UpdateChecklistItemInput,
  ) => Promise<checklistTypes.ChecklistItem>;
  /** 一键切换任务完成勾选状态（调用方：ChecklistBoard、ChecklistDetailPane）。 */
  readonly toggleItemDone: (input: {
    /** 目标任务 ID。 */
    readonly id: string;
    /** 目标完成勾选状态。 */
    readonly done: boolean;
  }) => Promise<checklistTypes.ChecklistItem>;
  /** 删除指定任务并在命中当前选中项时自动关闭详情面板（调用方：ChecklistDetailPane）。 */
  readonly deleteItem: (input: {
    /** 待删除任务的唯一 ID。 */
    readonly id: string;
  }) => Promise<void>;
  /** 为指定任务追加一条进展记录块（调用方：ChecklistBlockList）。 */
  readonly addBlock: (
    input: checklistTypes.CreateChecklistBlockInput,
  ) => Promise<checklistTypes.ChecklistBlock>;
  /** 更新指定任务下的单条进展记录块（调用方：ChecklistBlockList）。 */
  readonly updateBlock: (input: checklistTypes.UpdateChecklistBlockInput) => Promise<void>;
  /** 删除指定任务下的单条进展记录块（调用方：ChecklistBlockList）。 */
  readonly deleteBlock: (input: checklistTypes.DeleteChecklistBlockInput) => Promise<void>;
}

/** 列表拉取请求自增序号，用于丢弃乱序慢响应防止旧数据覆盖新状态。 */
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
 * 工作清单全局 Zustand 5 Store 实例。
 * 调用方：web/plugins/checklist/* 全部组件、web/App.tsx。
 */
export const useChecklistStore = zustand.create<ChecklistStoreState>((set, get) => ({
  items: [],
  selectedItemId: '',
  statusFilter: 'todo',
  selectedTags: [],
  tagMatchMode: 'and',
  searchKeyword: '',
  loading: false,
  errorMessage: '',
  lastLoadedAt: 0,
  subtaskFocusTargetId: '',
  subtaskFocusTick: 0,

  /** 从后端拉取全量工作清单任务列表，供筛选栏、卡片流与详情面板共享。 */
  async loadItems(input): Promise<void> {
    const silent = input !== undefined && input.silent === true;
    checklistLoadSeq += 1;
    /** 本次拉取请求对应的唯一递增序号。 */
    const mySeq = checklistLoadSeq;

    if (!silent) {
      set({ loading: true, errorMessage: '' });
    }

    try {
      const res = await checklistApi.fetchChecklistItems({ status: 'all', silent });
      if (mySeq !== checklistLoadSeq) return;

      /** 若当前选中的任务已被后端删除，自动清空选中态避免详情面板空挂。 */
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

  /** 选中目标任务展开右侧详情编辑面板。 */
  selectItem(input): void {
    const cleanId = input.itemId.trim();
    if (cleanId === get().selectedItemId) return;

    set({ selectedItemId: cleanId });
  },

  /** 收起右侧任务详情编辑面板。 */
  closeDetail(): void {
    if (get().selectedItemId.length === 0) return;

    set({ selectedItemId: '' });
  },

  /** 选中目标父任务并递增子任务聚焦脉冲，促使详情面板内输入框即时聚焦。 */
  requestSubtaskFocus(input): void {
    const cleanId = input.itemId.trim();
    if (cleanId.length === 0) return;

    set((prev) => ({
      selectedItemId: cleanId,
      subtaskFocusTargetId: cleanId,
      subtaskFocusTick: prev.subtaskFocusTick + 1,
    }));
  },

  /** 切换任务完成状态筛选条件（未完成 / 全部 / 已完成）。 */
  setStatusFilter(input): void {
    if (get().statusFilter === input.status) return;

    set({ statusFilter: input.status });
  },

  /** 切换单个标签的多选筛选状态。 */
  toggleTagFilter(input): void {
    const cleanTag = formatUtils.normalizeTagText({ raw: input.tag });
    if (cleanTag.length === 0) return;

    const currentTags = get().selectedTags;
    /** 切换后的最新已选标签数组。 */
    let nextTags: readonly string[] = [...currentTags, cleanTag];
    if (currentTags.includes(cleanTag)) {
      nextTags = currentTags.filter((item) => item !== cleanTag);
    }
    set({ selectedTags: nextTags });
  },

  /** 设置多标签组合筛选逻辑（且 AND / 或 OR）。 */
  setTagMatchMode(input): void {
    if (get().tagMatchMode === input.mode) return;

    set({ tagMatchMode: input.mode });
  },

  /** 一键在「且（AND）」与「或（OR）」之间切换标签组合逻辑。 */
  toggleTagMatchMode(): void {
    let nextMode: ChecklistTagMatchMode = 'or';
    if (get().tagMatchMode === 'or') {
      nextMode = 'and';
    }
    set({ tagMatchMode: nextMode });
  },

  /** 批量应用多标签数组及可选的「且 / 或」组合逻辑。 */
  applyTagFilter(input): void {
    const cleanTags = formatUtils.normalizeTagList({ raw: input.tags });
    if (input.tagMode !== undefined) {
      set({ selectedTags: cleanTags, tagMatchMode: input.tagMode });
      return;
    }
    set({ selectedTags: cleanTags });
  },

  /** 更新左侧实时搜索框输入关键词。 */
  setSearchKeyword(input): void {
    if (get().searchKeyword === input.keyword) return;

    set({ searchKeyword: input.keyword });
  },

  /** 一键清空关键词、已选标签并将状态还原为默认未完成。 */
  clearAllFilters(): void {
    set({
      statusFilter: 'todo',
      selectedTags: [],
      tagMatchMode: 'and',
      searchKeyword: '',
    });
  },

  /** 创建新任务条目并自动置顶写入列表，按需保持当前详情面板选中项或跳转至新建任务。 */
  async createItem(input): Promise<checklistTypes.ChecklistItem> {
    const created = await checklistApi.createChecklistItem(input);
    const nextItems = upsertItemInList({
      items: get().items,
      nextItem: created,
    });
    let nextSelectedId = created.id;
    if (input.preserveSelection === true) {
      nextSelectedId = get().selectedItemId;
    }
    set({
      items: nextItems,
      selectedItemId: nextSelectedId,
      errorMessage: '',
    });
    logger.logLine({
      tag: 'ACTION',
      from: 'ChecklistStore',
      target: 'createItem',
      reason: '用户新建工作清单任务',
      detail: `${created.id} · ${created.title}`,
    });
    return created;
  },

  /** 局部更新目标任务的标题、正文、标签或状态并同步本地缓存。 */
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

  /** 删除目标任务（同后端保持一致将其直属子任务升格至原父级）并同步关闭已删详情面板。 */
  async deleteItem(input): Promise<void> {
    await checklistApi.deleteChecklistItem({ id: input.id });
    const prevItems = get().items;
    const deletedTarget = prevItems.find((item) => item.id === input.id);
    let promotedParentId: string | null = null;
    if (deletedTarget !== undefined) {
      promotedParentId = deletedTarget.parentId;
    }
    const nextItems: checklistTypes.ChecklistItem[] = [];
    for (const item of prevItems) {
      if (item.id === input.id) {
        continue;
      }
      if (item.parentId === input.id) {
        nextItems.push({ ...item, parentId: promotedParentId });
        continue;
      }
      nextItems.push(item);
    }
    /** 若删掉的正是当前打开详情的任务，顺带关闭详情面板。 */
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
      from: 'ChecklistStore',
      target: 'deleteItem',
      reason: '用户删除工作清单任务',
      detail: input.id,
    });
  },

  /** 为目标任务追加一条进展记录块并立即刷新该任务详情。 */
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
    return res.block;
  },

  /** 修改目标任务下已有的单条进展记录块内容并同步列表。 */
  async updateBlock(input): Promise<void> {
    const res = await checklistApi.updateChecklistBlock(input);
    let nextItems = get().items;
    if (res.item !== undefined && res.item.id.length > 0) {
      nextItems = upsertItemInList({ items: nextItems, nextItem: res.item });
    }
    if (res.item === undefined) {
      nextItems = nextItems.map((item) => {
        if (item.id !== input.itemId) return item;

        const updatedBlocks = item.blocks.map((blk) => {
          if (blk.id !== input.blockId) return blk;
          if (res.block !== undefined && res.block.id.length > 0) return res.block;

          let nextTitle = blk.title;
          if (input.title !== undefined) {
            nextTitle = input.title;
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
        return { ...item, blocks: updatedBlocks, updatedAt: Date.now() };
      });
    }
    set({ items: nextItems });
  },

  /** 删除目标任务下的单条进展记录块并同步更新任务缓存。 */
  async deleteBlock(input): Promise<void> {
    const res = await checklistApi.deleteChecklistBlock(input);
    let nextItems = get().items;
    if (res.item !== undefined && res.item.id.length > 0) {
      nextItems = upsertItemInList({ items: nextItems, nextItem: res.item });
    }
    if (res.item === undefined) {
      nextItems = nextItems.map((item) => {
        if (item.id !== input.itemId) return item;

        return {
          ...item,
          blocks: item.blocks.filter((blk) => blk.id !== input.blockId),
          updatedAt: Date.now(),
        };
      });
    }
    set({ items: nextItems });
  },
}));
