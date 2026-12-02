/**
 * CTList 原生 AI 工具装配模块（归属 ctlist 插件）：
 * 幂等向 `ctx.tools` 注册 4 个标准 Bot Tool（`ctlist_list_items` / `ctlist_create_item` /
 * `ctlist_add_block` / `ctlist_update_item`），严格经 `ChecklistService` 读写清单并执行类型校验。
 */
import type * as cordis from 'cordis';
import type { Session } from '../../Sessions.ts';
import type { Tools, ToolSpec } from '../../Tools.ts';
import type { ChecklistItem } from './Checklist.ts';

/** 挂载 CTList 原生 AI 工具的单对象入参（遵循 `#783` 规范）。 */
export interface MountChecklistToolsInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
}

/** `ctlist_list_items` 返回的单条精简清单摘要。 */
export interface ChecklistToolItemSummary {
  readonly id: string;                 /** 清单项主键 ID */
  readonly parentId: string | null;    /** 父任务 ID（顶级任务为 null） */
  readonly title: string;              /** 清单项标题 */
  readonly done: boolean;              /** 是否已完成 */
  readonly tags: readonly string[];    /** 归一化标签数组 */
  readonly blockCount: number;         /** 块（Cell）总数量 */
  readonly updatedAt: number;          /** 最近更新毫秒时间戳 */
}

/** `ctlist_add_block` 允许的块形态枚举。 */
export type ChecklistToolBlockKind = 'text' | 'checklist';

/** 解析后的 `ctlist_list_items` 过滤条件。 */
interface ParsedListItemsArgs {
  readonly query?: string;              /** 可选关键词子串（小写归一化） */
  readonly tag?: string;                /** 可选标签过滤（去前导 # 并小写归一化） */
  readonly hasParentFilter: boolean;    /** 是否启用了 parentId 精确筛选 */
  readonly parentId: string | null;     /** 筛选目标父任务 ID（null 表示仅顶级任务） */
  readonly onlyOpen: boolean;           /** 是否仅返回未完成项 */
  readonly limit: number;               /** 返回条目数上限（1~100） */
}

/** 解析后的 `ctlist_create_item` 参数。 */
interface ParsedCreateItemArgs {
  readonly title: string;                 /** 非空任务标题 */
  readonly parentId?: string | null;      /** 可选父任务 ID */
  readonly tags?: readonly string[];      /** 可选标签数组 */
  readonly initialText?: string;          /** 可选初始正文块内容 */
}

/** 解析后的 `ctlist_add_block` 参数。 */
interface ParsedAddBlockArgs {
  readonly itemId: string;                  /** 目标任务 ID */
  readonly text: string;                    /** 非空块正文内容 */
  readonly kind: ChecklistToolBlockKind;    /** 块形态（text / checklist） */
  readonly author?: string;                 /** 可选显式作者名 */
}

/** 解析后的 `ctlist_update_item` 参数。 */
interface ParsedUpdateItemArgs {
  readonly itemId: string;              /** 目标任务 ID */
  readonly title?: string;              /** 可选新标题 */
  readonly done?: boolean;              /** 可选新完成状态 */
  readonly tags?: readonly string[];    /** 可选新标签数组 */
}

/** `ctlist_list_items` 默认返回条数。 */
const DEFAULT_LIST_LIMIT = 30;

/** `ctlist_list_items` 允许的最大返回条数上限。 */
const MAX_LIST_LIMIT = 100;

/** AI 追加块未解析到机器人名时的默认作者名。 */
const DEFAULT_AI_AUTHOR = 'Bot';

/** 允许调用 CTList 工具的会话类型列表。 */
const CTLIST_TOOL_SESSION_KINDS: readonly string[] = ['front', 'work', 'background'];

/** 已绑定过 CTList 工具延迟补挂钩子的 Cordis 上下文集合（防重复注册）。 */
const hookedContexts = new WeakSet<cordis.Context>();

/**
 * 校验并返回非空字符串字段；类型不符或空白串时抛出清晰中文错误。
 * @param input 字段名与原始参数值。
 * @returns 去除首尾空白后的非空字符串。
 */
function parseRequiredNonEmptyString(input: {
  readonly fieldName: string;    /** 字段名（用于错误提示） */
  readonly rawValue: unknown;    /** 原始入参值 */
}): string {
  if (typeof input.rawValue !== 'string') {
    throw new Error(`参数 ${input.fieldName} 必须为非空字符串`);
  }
  const trimmedText = input.rawValue.trim();
  if (trimmedText.length === 0) {
    throw new Error(`参数 ${input.fieldName} 不能为空字符串`);
  }
  return trimmedText;
}

/**
 * 校验可选字符串数组标签参数；非数组或元素非字符串时抛出清晰中文错误。
 * @param rawTags 原始 tags 入参。
 * @returns 字符串数组或 undefined。
 */
function parseOptionalStringTags(rawTags: unknown): string[] | undefined {
  if (rawTags === undefined) return undefined;

  if (!Array.isArray(rawTags)) {
    throw new Error('参数 tags 必须为字符串数组');
  }
  const collectedTags: string[] = [];
  for (const tagEntry of rawTags) {
    if (typeof tagEntry !== 'string') {
      throw new Error('参数 tags 数组中的每个元素必须为字符串');
    }
    collectedTags.push(tagEntry);
  }
  return collectedTags;
}

/**
 * 校验并解析 `ctlist_list_items` 工具入参。
 * @param rawArgs 工具原始入参对象。
 * @returns 严格校验并归一化后的过滤条件。
 */
function parseListItemsArgs(rawArgs: Record<string, unknown>): ParsedListItemsArgs {
  let query: string | undefined;
  if (rawArgs.query !== undefined) {
    if (typeof rawArgs.query !== 'string') {
      throw new Error('参数 query 必须为字符串');
    }
    const cleanQuery = rawArgs.query.trim().toLowerCase();
    if (cleanQuery.length > 0) {
      query = cleanQuery;
    }
  }

  let tag: string | undefined;
  if (rawArgs.tag !== undefined) {
    if (typeof rawArgs.tag !== 'string') {
      throw new Error('参数 tag 必须为字符串');
    }
    const cleanTag = rawArgs.tag.trim().replace(/^#+/u, '').trim().toLowerCase();
    if (cleanTag.length > 0) {
      tag = cleanTag;
    }
  }

  let hasParentFilter = false;
  let parentId: string | null = null;
  if (rawArgs.parentId !== undefined) {
    if (rawArgs.parentId !== null && typeof rawArgs.parentId !== 'string') {
      throw new Error('参数 parentId 必须为字符串或 null');
    }
    hasParentFilter = true;
    if (typeof rawArgs.parentId === 'string') {
      const trimmedParent = rawArgs.parentId.trim();
      if (trimmedParent.length > 0) {
        parentId = trimmedParent;
      }
    }
  }

  let onlyOpen = false;
  if (rawArgs.onlyOpen !== undefined) {
    if (typeof rawArgs.onlyOpen !== 'boolean') {
      throw new Error('参数 onlyOpen 必须为布尔值');
    }
    onlyOpen = rawArgs.onlyOpen;
  }

  let limit = DEFAULT_LIST_LIMIT;
  if (rawArgs.limit !== undefined) {
    if (typeof rawArgs.limit !== 'number' || !Number.isInteger(rawArgs.limit) || rawArgs.limit < 1) {
      throw new Error('参数 limit 必须为大于等于 1 的整数');
    }
    limit = Math.min(rawArgs.limit, MAX_LIST_LIMIT);
  }

  return {
    query,              /** 归一化关键词 */
    tag,                /** 归一化标签 */
    hasParentFilter,    /** 是否启用父任务筛选 */
    parentId,           /** 目标父任务 ID */
    onlyOpen,           /** 是否仅看未完成项 */
    limit,              /** 返回条数上限 */
  };
}

/**
 * 校验并解析 `ctlist_create_item` 工具入参。
 * @param rawArgs 工具原始入参对象。
 * @returns 严格校验后的新建参数。
 */
function parseCreateItemArgs(rawArgs: Record<string, unknown>): ParsedCreateItemArgs {
  const title = parseRequiredNonEmptyString({ fieldName: 'title', rawValue: rawArgs.title });

  let parentId: string | null | undefined;
  if (rawArgs.parentId !== undefined) {
    if (rawArgs.parentId !== null && typeof rawArgs.parentId !== 'string') {
      throw new Error('参数 parentId 必须为字符串或 null');
    }
    parentId = rawArgs.parentId;
  }

  const tags = parseOptionalStringTags(rawArgs.tags);

  let initialText: string | undefined;
  if (rawArgs.initialText !== undefined) {
    if (typeof rawArgs.initialText !== 'string') {
      throw new Error('参数 initialText 必须为字符串');
    }
    initialText = rawArgs.initialText;
  }

  return {
    title,          /** 任务标题 */
    parentId,       /** 可选父任务 ID */
    tags,           /** 可选标签数组 */
    initialText,    /** 可选初始块文本 */
  };
}

/**
 * 校验并解析 `ctlist_add_block` 工具入参。
 * @param rawArgs 工具原始入参对象。
 * @returns 严格校验后的追加块参数。
 */
function parseAddBlockArgs(rawArgs: Record<string, unknown>): ParsedAddBlockArgs {
  const itemId = parseRequiredNonEmptyString({ fieldName: 'itemId', rawValue: rawArgs.itemId });
  if (typeof rawArgs.text !== 'string' || rawArgs.text.trim().length === 0) {
    throw new Error('参数 text 必须为非空字符串');
  }
  const text = rawArgs.text;

  let kind: ChecklistToolBlockKind = 'text';
  if (rawArgs.kind !== undefined) {
    if (rawArgs.kind !== 'text' && rawArgs.kind !== 'checklist') {
      throw new Error('参数 kind 仅支持 text 或 checklist');
    }
    kind = rawArgs.kind;
  }

  let author: string | undefined;
  if (rawArgs.author !== undefined) {
    if (typeof rawArgs.author !== 'string') {
      throw new Error('参数 author 必须为字符串');
    }
    const trimmedAuthor = rawArgs.author.trim();
    if (trimmedAuthor.length > 0) {
      author = trimmedAuthor;
    }
  }

  return {
    itemId,    /** 目标清单任务 ID */
    text,      /** 非空块文本 */
    kind,      /** 块形态 */
    author,    /** 可选显式作者名 */
  };
}

/**
 * 校验并解析 `ctlist_update_item` 工具入参。
 * @param rawArgs 工具原始入参对象。
 * @returns 严格校验后的局部更新参数。
 */
function parseUpdateItemArgs(rawArgs: Record<string, unknown>): ParsedUpdateItemArgs {
  const itemId = parseRequiredNonEmptyString({ fieldName: 'itemId', rawValue: rawArgs.itemId });

  let title: string | undefined;
  if (rawArgs.title !== undefined) {
    title = parseRequiredNonEmptyString({ fieldName: 'title', rawValue: rawArgs.title });
  }

  let done: boolean | undefined;
  if (rawArgs.done !== undefined) {
    if (typeof rawArgs.done !== 'boolean') {
      throw new Error('参数 done 必须为布尔值');
    }
    done = rawArgs.done;
  }

  const tags = parseOptionalStringTags(rawArgs.tags);

  if (title === undefined && done === undefined && tags === undefined) {
    throw new Error('至少需要提供 title、done 或 tags 中的一个更新字段');
  }

  return {
    itemId,    /** 目标清单任务 ID */
    title,     /** 可选新标题 */
    done,      /** 可选新完成状态 */
    tags,      /** 可选新标签数组 */
  };
}

/**
 * 判断单条清单项是否命中 `ctlist_list_items` 过滤条件。
 * @param input 清单项与解析后的过滤条件。
 * @returns 命中返回 true。
 */
function matchesChecklistFilter(input: {
  readonly record: ChecklistItem;          /** 待评估清单项 */
  readonly filter: ParsedListItemsArgs;    /** 归一化过滤条件 */
}): boolean {
  const { record, filter } = input;
  if (filter.onlyOpen && record.done) return false;

  if (filter.hasParentFilter) {
    const normalizedRecordParent = record.parentId ?? null;
    if (normalizedRecordParent !== filter.parentId) return false;
  }

  if (filter.tag !== undefined) {
    const targetTag = filter.tag;
    const tagMatched = record.tags.some((entry) => entry.toLowerCase() === targetTag);
    if (!tagMatched) return false;
  }

  if (filter.query !== undefined) {
    const targetQuery = filter.query;
    const titleHit = record.title.toLowerCase().includes(targetQuery);
    const contentHit = record.content.toLowerCase().includes(targetQuery);
    const tagHit = record.tags.some((entry) => entry.toLowerCase().includes(targetQuery));
    const blockHit = record.blocks.some((block) => block.content.toLowerCase().includes(targetQuery));
    if (!titleHit && !contentHit && !tagHit && !blockHit) return false;
  }

  return true;
}

/**
 * 将完整清单记录映射为精简 AI 工具摘要结构。
 * @param record 原始清单记录。
 * @returns 精简摘要对象。
 */
function toChecklistToolItemSummary(record: ChecklistItem): ChecklistToolItemSummary {
  return {
    id: record.id,                        /** 清单项主键 ID */
    parentId: record.parentId ?? null,    /** 父任务 ID */
    title: record.title,                  /** 清单标题 */
    done: record.done,                    /** 完成状态 */
    tags: [...record.tags],               /** 标签列表副本 */
    blockCount: record.blocks.length,     /** 块总数 */
    updatedAt: record.updatedAt,          /** 最近更新毫秒时间戳 */
  };
}

/**
 * 从当前会话元数据或可选 `ctx.bots` 服务解析机器人显示名称（缺省回退 `'Bot'`）。
 * @param input 上下文、当前会话实例及可选显式作者名。
 * @returns 最终块作者显示名。
 */
async function resolveSessionBotAuthor(input: {
  readonly ctx: cordis.Context;        /** Cordis 上下文句柄 */
  readonly session: Session;           /** 当前调用工具的会话实例 */
  readonly explicitAuthor?: string;    /** 可选显式传入作者名 */
}): Promise<string> {
  if (input.explicitAuthor !== undefined && input.explicitAuthor.trim().length > 0) {
    return input.explicitAuthor.trim();
  }

  const metaBotName = input.session.getMeta<unknown>('botName');
  if (typeof metaBotName === 'string' && metaBotName.trim().length > 0) return metaBotName.trim();

  const botsSvc = input.ctx.get('bots') as
    | { getSession?: (id: string) => Promise<{ readonly botName?: string } | undefined> }
    | undefined;
  if (botsSvc !== undefined && typeof botsSvc.getSession === 'function') {
    const storedSession = await botsSvc.getSession(input.session.row.id);
    if (storedSession !== undefined && typeof storedSession.botName === 'string') {
      const cleanBotName = storedSession.botName.trim();
      if (cleanBotName.length > 0) return cleanBotName;
    }
  }

  return DEFAULT_AI_AUTHOR;
}

/**
 * 幂等向 `Tools` 服务注册单个工具（若同名工具已注册则静默跳过）。
 * @param input 工具服务与待注册工具定义。
 */
function registerToolIdempotent(input: {
  readonly toolsSvc: Tools;       /** 工具骨架服务 */
  readonly toolSpec: ToolSpec;    /** 待注册工具定义 */
}): void {
  const existingTools = input.toolsSvc.listForKind('front');
  const alreadyRegistered = existingTools.some((entry) => entry.name === input.toolSpec.name);
  if (alreadyRegistered) return;

  input.toolsSvc.register(input.toolSpec);
}

/**
 * 构建并幂等注册 CTList 的 4 个标准 Bot Tool（`ctlist_list_items` / `ctlist_create_item` /
 * `ctlist_add_block` / `ctlist_update_item`）。
 * @param ctx Cordis 插件上下文句柄。
 */
function registerChecklistToolsIfAvailable(ctx: cordis.Context): void {
  const toolsSvc: Tools | undefined = ctx.get('tools');
  if (toolsSvc === undefined) return;

  //M 1. ctlist_list_items：按条件过滤清单项并返回精简摘要与总命中数。
  registerToolIdempotent({
    toolsSvc,
    toolSpec: {
      name: 'ctlist_list_items',
      description: '查询 CTList 清单中的任务列表，支持关键词、标签、父任务、仅未完成与数量上限过滤。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '可选关键词（匹配标题、正文、标签或块内容）' },
          tag: { type: 'string', description: '可选标签过滤（有无前导 # 均可）' },
          parentId: { type: ['string', 'null'], description: '可选父任务 ID（null 或空串表示仅顶级任务）' },
          onlyOpen: { type: 'boolean', description: '是否仅返回未完成（done=false）任务' },
          limit: { type: 'integer', description: '最大返回条数（默认 30，上限 100）' },
        },
        additionalProperties: false,
      },
      sessionKinds: CTLIST_TOOL_SESSION_KINDS,
      run: (args) => {
        const filter = parseListItemsArgs(args);
        const allItems = ctx.checklist.listItems();
        const matchedItems = allItems.filter((record) => matchesChecklistFilter({ record, filter }));
        const limitedSummaries = matchedItems
          .slice(0, filter.limit)
          .map((record) => toChecklistToolItemSummary(record));
        return JSON.stringify({
          ok: true,
          totalCount: matchedItems.length,
          items: limitedSummaries,
        });
      },
    },
  });

  //M 2. ctlist_create_item：经 ChecklistService 创建任务，若提供 initialText 自动追加 AI 文本块。
  registerToolIdempotent({
    toolsSvc,
    toolSpec: {
      name: 'ctlist_create_item',
      description: '在 CTList 清单中创建新任务或子任务，可选附带标签与初始文本说明块。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '必填非空任务标题' },
          parentId: { type: ['string', 'null'], description: '可选父任务 ID（创建子任务时传入）' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选标签字符串数组' },
          initialText: { type: 'string', description: '可选初始文本内容（非空时自动追加一个 AI 文本块）' },
        },
        required: ['title'],
        additionalProperties: false,
      },
      requiredParams: ['title'],
      sessionKinds: CTLIST_TOOL_SESSION_KINDS,
      run: async (args, session) => {
        const parsed = parseCreateItemArgs(args);
        const createdItem = ctx.checklist.createItem({
          title: parsed.title,
          parentId: parsed.parentId,
          tags: parsed.tags,
        });

        if (parsed.initialText !== undefined && parsed.initialText.trim().length > 0) {
          const blockAuthor = await resolveSessionBotAuthor({ ctx, session });
          ctx.checklist.createBlock({
            itemId: createdItem.id,
            type: 'markdown',
            content: parsed.initialText,
            author: blockAuthor,
            authorRole: 'ai',
          });
        }

        return JSON.stringify({
          ok: true,
          id: createdItem.id,
          title: createdItem.title,
          parentId: createdItem.parentId ?? null,
          tags: createdItem.tags,
        });
      },
    },
  });

  //M 3. ctlist_add_block：向目标清单任务追加 AI 署名块（默认 markdown / checklist）。
  registerToolIdempotent({
    toolsSvc,
    toolSpec: {
      name: 'ctlist_add_block',
      description: '向指定 CTList 清单任务追加一个 AI 署名内容块（支持 text 或 checklist 形态）。',
      parameters: {
        type: 'object',
        properties: {
          itemId: { type: 'string', description: '目标清单任务 ID' },
          text: { type: 'string', description: '必填非空块内容文本' },
          kind: { type: 'string', enum: ['text', 'checklist'], description: '块形态（默认 text）' },
          author: { type: 'string', description: '可选作者名称（省略时自动取当前机器人名或 Bot）' },
        },
        required: ['itemId', 'text'],
        additionalProperties: false,
      },
      requiredParams: ['itemId', 'text'],
      sessionKinds: CTLIST_TOOL_SESSION_KINDS,
      run: async (args, session) => {
        const parsed = parseAddBlockArgs(args);
        const blockAuthor = await resolveSessionBotAuthor({
          ctx,
          session,
          explicitAuthor: parsed.author,
        });
        let blockType = 'markdown';
        if (parsed.kind === 'checklist') {
          blockType = 'checklist';
        }
        const mutation = ctx.checklist.createBlock({
          itemId: parsed.itemId,
          type: blockType,
          content: parsed.text,
          author: blockAuthor,
          authorRole: 'ai',
        });
        if (mutation === undefined) {
          throw new Error(`未找到目标清单任务：${parsed.itemId}`);
        }
        return JSON.stringify({
          ok: true,
          itemId: parsed.itemId,
          blockId: mutation.block.id,
          kind: parsed.kind,
        });
      },
    },
  });

  //M 4. ctlist_update_item：经 ChecklistService 更新任务标题、完成状态或标签。
  registerToolIdempotent({
    toolsSvc,
    toolSpec: {
      name: 'ctlist_update_item',
      description: '更新指定 CTList 清单任务的标题、完成状态或标签列表。',
      parameters: {
        type: 'object',
        properties: {
          itemId: { type: 'string', description: '目标清单任务 ID' },
          title: { type: 'string', description: '可选新任务标题（非空）' },
          done: { type: 'boolean', description: '可选新完成状态（true 已完成 / false 未完成）' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选全量替换的新标签数组' },
        },
        required: ['itemId'],
        additionalProperties: false,
      },
      requiredParams: ['itemId'],
      sessionKinds: CTLIST_TOOL_SESSION_KINDS,
      run: (args) => {
        const parsed = parseUpdateItemArgs(args);
        const updatedItem = ctx.checklist.updateItem({
          id: parsed.itemId,
          title: parsed.title,
          done: parsed.done,
          tags: parsed.tags,
        });
        if (updatedItem === undefined) {
          throw new Error(`未找到目标清单任务：${parsed.itemId}`);
        }
        return JSON.stringify({
          ok: true,
          id: updatedItem.id,
          title: updatedItem.title,
          done: updatedItem.done,
          tags: updatedItem.tags,
          updatedAt: updatedItem.updatedAt,
        });
      },
    },
  });
}

/**
 * 幂等挂载 CTList 原生 AI 工具：立即尝试向 `ctx.tools` 注册，并在 `ready` 事件补挂兜底。
 * @param input 包含 Cordis 上下文的单对象入参（遵循 `#783` 规范）。
 */
export function mountChecklistTools(input: MountChecklistToolsInput): void {
  const { ctx } = input;
  registerChecklistToolsIfAvailable(ctx);

  if (hookedContexts.has(ctx)) return;

  hookedContexts.add(ctx);
  ctx.on('ready', () => {
    registerChecklistToolsIfAvailable(ctx);
  });
}
