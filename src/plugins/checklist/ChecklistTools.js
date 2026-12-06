// @ts-check
/**
 * 积木 AI 工作清单（Checklist）极简 AI 工具注册器（归属 checklist 插件目录）：
 * 1. 核心职责：向 tools 服务登记 checklist_list / checklist_create / checklist_update / checklist_add_block
 *    四个极简 AI 工具，对 front 与 work 会话均开放，直接复用 Checklist 实例现成方法；
 * 2. 拆出原因：与 checklist/Index.js 的服务主体解耦，确保两文件舒展可读且零冗余防御；
 * 3. 核心导出：registerChecklistTools（由 src/plugins/checklist/Index.js 的 Checklist.constructor 调用）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';

/** 允许调用工作清单 AI 工具的会话类型列表（同时对 front 与 work 开放）。 */
const CHECKLIST_TOOL_SESSION_KINDS = ['front', 'work'];

/**
 * 从工具入参安全读取可选标签数组（非数组返回 undefined）。
 * @param {unknown} rawTags 原始 tags 参数值。
 * @returns {readonly string[] | undefined} 清洗后的标签字符串数组或 undefined。
 */
function readOptionalTags(rawTags) {
  if (!Array.isArray(rawTags)) return undefined;

  return recordUtils.readStringList(rawTags);
}

/**
 * 推导记录块署名作者（优先工具入参 author，缺省读取当前会话 botName/botId，最终兜底 'ai'）。
 * @param {{
 *   readonly args: Record<string, unknown>,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 * }} input 工具入参与当前会话实例。
 * @returns {string} 署名作者展示文本。
 */
function resolveBlockAuthor(input) {
  const explicitAuthor = recordUtils.readOptionalText({ record: input.args, key: 'author' });
  if (explicitAuthor !== undefined) return explicitAuthor;

  const rawBotName = input.session.读取扩展数据('botName');
  if (typeof rawBotName === 'string' && rawBotName.trim().length > 0) return rawBotName.trim();

  const rawBotId = input.session.读取扩展数据('botId');
  if (typeof rawBotId === 'string' && rawBotId.trim().length > 0) return rawBotId.trim();

  return 'ai';
}

/**
 * 向 tools 骨架服务登记 4 个工作清单极简 AI 工具（checklist_list / create / update / add_block）。
 * 调用方：由 src/plugins/checklist/Index.js 的 Checklist.constructor 在初始化数据库后调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly checklist: import('../../types/Types.ts').ChecklistApi,
 * }} deps 总线门面与当前工作清单服务实例。
 */
export function registerChecklistTools(deps) {
  const { bus, checklist } = deps;

  //==========================================================
  //  1. 登记 checklist_list：按状态、标签与关键词查询任务列表
  //==========================================================
  bus.CallFn({
    from: 'checklist',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'checklist_list',
        owner: 'checklist',
        description: '查询工作清单任务列表，支持按状态（all/todo/done）、标签（tag）与关键词（q）筛选。',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', description: '可选状态过滤：all / todo / done' },
            tag: { type: 'string', description: '可选标签过滤（支持 # 前缀与逗号分隔多标签）' },
            q: { type: 'string', description: '可选全文关键词检索（匹配标题、正文、标签与记录块）' },
          },
          required: [],
        },
        sessionKinds: CHECKLIST_TOOL_SESSION_KINDS,
        run: (toolInput) => {
          const result = checklist.listItems({
            status: recordUtils.readOptionalText({ record: toolInput.args, key: 'status' }),
            tag: recordUtils.readOptionalText({ record: toolInput.args, key: 'tag' }),
            q: recordUtils.readOptionalText({ record: toolInput.args, key: 'q' }),
          });
          return JSON.stringify(result);
        },
      },
    ],
    reason: '初始化：登记 checklist_list 工具供 AI 检索工作清单任务',
  });

  //==========================================================
  //  2. 登记 checklist_create：新建工作清单任务（支持父子与标签）
  //==========================================================
  bus.CallFn({
    from: 'checklist',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'checklist_create',
        owner: 'checklist',
        description: '在工作清单中新建一条任务（支持设置标题、正文、标签数组、父任务 ID 与完成态）。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '必填：任务标题' },
            content: { type: 'string', description: '可选：任务 Markdown 正文说明' },
            tags: { type: 'array', items: { type: 'string' }, description: '可选：标签数组' },
            parentId: { type: 'string', description: '可选：父任务编号（省略为顶层任务）' },
            done: { type: 'boolean', description: '可选：初始完成状态（默认 false）' },
            sortOrder: { type: 'integer', description: '可选：排序权重整数（默认 0）' },
          },
          required: ['title'],
        },
        requiredParams: ['title'],
        sessionKinds: CHECKLIST_TOOL_SESSION_KINDS,
        run: (toolInput) => {
          const title = recordUtils.readOptionalText({ record: toolInput.args, key: 'title', allowEmpty: true });
          if (title === undefined) throw new Error('参数 title 必须为字符串');

          /** 可选完成态布尔值 @type {boolean | undefined} */
          let done;
          if (typeof toolInput.args.done === 'boolean') {
            done = toolInput.args.done;
          }
          /** 可选排序权重整数 @type {number | undefined} */
          let sortOrder;
          if (typeof toolInput.args.sortOrder === 'number' && Number.isFinite(toolInput.args.sortOrder)) {
            sortOrder = toolInput.args.sortOrder;
          }
          const item = checklist.createItem({
            title,
            content: recordUtils.readOptionalText({ record: toolInput.args, key: 'content', allowEmpty: true }),
            tags: readOptionalTags(toolInput.args.tags),
            parentId: recordUtils.readOptionalText({ record: toolInput.args, key: 'parentId', allowEmpty: true }),
            done,
            sortOrder,
          });
          return JSON.stringify({ ok: true, item });
        },
      },
    ],
    reason: '初始化：登记 checklist_create 工具供 AI 新建工作清单任务',
  });

  //==========================================================
  //  3. 登记 checklist_update：局部更新工作清单任务字段或完成状态
  //==========================================================
  bus.CallFn({
    from: 'checklist',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'checklist_update',
        owner: 'checklist',
        description: '按任务 ID 局部更新工作清单任务的标题、正文、标签、完成状态、父级或排序权重。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '必填：目标任务 20 位编号' },
            title: { type: 'string', description: '可选：新任务标题' },
            content: { type: 'string', description: '可选：新任务正文' },
            tags: { type: 'array', items: { type: 'string' }, description: '可选：替换后的标签数组' },
            done: { type: 'boolean', description: '可选：是否已完成' },
            parentId: { type: 'string', description: '可选：新父任务编号（空串升为根任务）' },
            sortOrder: { type: 'integer', description: '可选：新排序权重整数' },
          },
          required: ['id'],
        },
        requiredParams: ['id'],
        sessionKinds: CHECKLIST_TOOL_SESSION_KINDS,
        run: (toolInput) => {
          const id = recordUtils.readOptionalText({ record: toolInput.args, key: 'id', allowEmpty: true });
          if (id === undefined) throw new Error('参数 id 必须为字符串');

          /** 可选完成态布尔值 @type {boolean | undefined} */
          let done;
          if (typeof toolInput.args.done === 'boolean') {
            done = toolInput.args.done;
          }
          /** 可选排序权重整数 @type {number | undefined} */
          let sortOrder;
          if (typeof toolInput.args.sortOrder === 'number' && Number.isFinite(toolInput.args.sortOrder)) {
            sortOrder = toolInput.args.sortOrder;
          }
          const item = checklist.updateItem({
            id,
            title: recordUtils.readOptionalText({ record: toolInput.args, key: 'title', allowEmpty: true }),
            content: recordUtils.readOptionalText({ record: toolInput.args, key: 'content', allowEmpty: true }),
            tags: readOptionalTags(toolInput.args.tags),
            done,
            parentId: recordUtils.readOptionalText({ record: toolInput.args, key: 'parentId', allowEmpty: true }),
            sortOrder,
          });
          return JSON.stringify({ ok: true, item });
        },
      },
    ],
    reason: '初始化：登记 checklist_update 工具供 AI 更新工作清单任务',
  });

  //==========================================================
  //  4. 登记 checklist_add_block：向指定任务追加进展或讨论记录块
  //==========================================================
  bus.CallFn({
    from: 'checklist',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'checklist_add_block',
        owner: 'checklist',
        description: '向指定工作清单任务追加一条署名进展或讨论记录块（自动署名当前机器人并默认 ai 角色）。',
        parameters: {
          type: 'object',
          properties: {
            itemId: { type: 'string', description: '必填：所属目标任务 20 位编号' },
            content: { type: 'string', description: '必填：记录块 Markdown 正文内容' },
            title: { type: 'string', description: '可选：记录块小标题' },
            type: { type: 'string', description: '可选：记录块展示类型（默认 markdown）' },
            author: { type: 'string', description: '可选：记录块署名作者（缺省取当前机器人名称）' },
            authorRole: { type: 'string', description: '可选：作者角色（ai 或 human，默认 ai）' },
          },
          required: ['itemId', 'content'],
        },
        requiredParams: ['itemId', 'content'],
        sessionKinds: CHECKLIST_TOOL_SESSION_KINDS,
        run: (toolInput) => {
          const itemId = recordUtils.readOptionalText({ record: toolInput.args, key: 'itemId', allowEmpty: true });
          const content = recordUtils.readOptionalText({ record: toolInput.args, key: 'content', allowEmpty: true });
          if (itemId === undefined || content === undefined) {
            throw new Error('参数 itemId 与 content 必须为字符串');
          }
          let authorRole = recordUtils.readOptionalText({ record: toolInput.args, key: 'authorRole' });
          if (authorRole === undefined) {
            authorRole = 'ai';
          }
          const result = checklist.addBlock({
            itemId,
            content,
            title: recordUtils.readOptionalText({ record: toolInput.args, key: 'title' }),
            type: recordUtils.readOptionalText({ record: toolInput.args, key: 'type' }),
            author: resolveBlockAuthor({ args: toolInput.args, session: toolInput.session }),
            authorRole,
          });
          return JSON.stringify({ ok: true, item: result.item, block: result.block });
        },
      },
    ],
    reason: '初始化：登记 checklist_add_block 工具供 AI 追加工作清单任务记录块',
  });
}
