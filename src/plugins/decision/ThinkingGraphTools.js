// @ts-check
/**
 * 积木 AI 思考图内置与外部 HTTP 统一工具注册模块（归属 decision 插件目录）：
 * 1. 向 tools 骨架登记 thinking_graph_get / thinking_graph_upsert_node / thinking_graph_register_check；
 * 2. 透传 Obsidian 双向双链、标签、工具节点绑定、演进副本参数与知识工具引用顺序号；
 * 3. 内部会话通过 SessionLoopHelper 直调，外部 AI 通过 POST /api/tools/execute 与 /api/thinking-graph/* 共享底层逻辑。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as knowledgeVaultSync from './KnowledgeVaultSync.js';
import * as thinkingGraphStore from './ThinkingGraphStore.js';

/** 允许的思考节点语义类别映射表。 @type {ReadonlyMap<string, import('../../types/Types.ts').ThinkingNodeType>} */
const NODE_TYPE_MAP = new Map([
  ['topic', 'topic'],
  ['constraint', 'constraint'],
  ['execution', 'execution'],
  ['knowledge', 'knowledge'],
  ['tool', 'tool'],
]);

/** 允许的检查登记使用类别映射表。 @type {ReadonlyMap<string, 'knowledge' | 'tool' | 'constraint'>} */
const USAGE_KIND_MAP = new Map([
  ['knowledge', 'knowledge'],
  ['tool', 'tool'],
  ['constraint', 'constraint'],
]);

/**
 * 解析可选思考节点语义类别字符串。
 * 建议英文：parseOptionalNodeType
 * @param {unknown} raw 原始 nodeType 参数值。
 * @returns {import('../../types/Types.ts').ThinkingNodeType | undefined} 合法节点类别或 undefined。
 */
function 读取可选节点类别(raw) {
  if (typeof raw !== 'string') return undefined;

  return NODE_TYPE_MAP.get(raw.trim().toLowerCase());
}

/**
 * 解析可选检查登记用途类别字符串。
 * 建议英文：parseOptionalUsageKind
 * @param {unknown} raw 原始 usageKind 参数值。
 * @returns {'knowledge' | 'tool' | 'constraint' | undefined} 合法用途类别或 undefined。
 */
function 读取可选检查用途(raw) {
  if (typeof raw !== 'string') return undefined;

  return USAGE_KIND_MAP.get(raw.trim().toLowerCase());
}

/**
 * 从参数对象读取可选字符串数组字段（未传或非数组返回 undefined）。
 * 建议英文：readOptionalStringArray
 * @param {{ readonly record: Record<string, unknown>, readonly key: string }} input 参数对象与字段名。
 * @returns {readonly string[] | undefined} 过滤后的字符串数组或 undefined。
 */
function 读取可选字符串数组(input) {
  const raw = input.record[input.key];
  if (!Array.isArray(raw)) return undefined;

  return raw.filter((item) => typeof item === 'string');
}

/**
 * 从参数对象读取可选有限数字字段（非有限数返回 undefined）。
 * 建议英文：readOptionalFiniteNumber
 * @param {{ readonly record: Record<string, unknown>, readonly key: string }} input 参数对象与字段名。
 * @returns {number | undefined} 有限数字值或 undefined。
 */
function 读取可选有限数字(input) {
  const raw = input.record[input.key];
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;

  return undefined;
}

/**
 * 登记思考图全部 3 个内置工具至 tools 骨架插件。
 * 调用方：由 src/plugins/decision/Index.js 的 Decision.constructor 调用。
 * 建议英文：registerThinkingGraphTools
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 总线门面实例。
 */
export function 注册思考图工具(input) {
  const bus = input.bus;

  // ==================== 1. 登记查询思考图只读工具（thinking_graph_get） ====================
  bus.CallFn({
    from: 'decision',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'thinking_graph_get',
        description: '查询指定机器人的思考图（主题、约束、执行分支、知识卡片、工具节点、双链与演进历史）',
        owner: 'decision',
        sessionKinds: ['front', 'work'],
        requiredParams: ['botId'],
        parameters: {
          type: 'object',
          properties: {
            botId: { type: 'string', description: '目标机器人唯一 ID（如 xiaohe）' },
          },
          required: ['botId'],
        },
        run: (toolInput) => {
          const botId = recordUtils.readStringField({ record: toolInput.args, keys: ['botId'] });
          const graph = thinkingGraphStore.查询思考图({ bus, botId });
          return JSON.stringify(graph);
        },
      },
    ],
    reason: '登记 thinking_graph_get 工具供内外 AI 读取中心主题与强行约束',
  });

  // ==================== 2. 登记思考节点创建与演进工具（thinking_graph_upsert_node） ====================
  bus.CallFn({
    from: 'decision',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'thinking_graph_upsert_node',
        description: '创建或更新思考图节点（支持知识卡、工具节点、标签、双向双链与演进副本）',
        owner: 'decision',
        sessionKinds: ['front', 'work'],
        requiredParams: ['botId', 'title'],
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '可选既有节点 ID（传入即更新，缺省即新建）' },
            botId: { type: 'string', description: '目标机器人 ID' },
            parentId: { type: 'string', description: '可选父节点 ID（中心主题留空）' },
            nodeType: { type: 'string', description: 'topic | constraint | execution | knowledge | tool' },
            category: { type: 'string', description: '可选自定义知识分类标签（缺省按 nodeType 自动映射）' },
            title: { type: 'string', description: '节点标题（落盘保留前 60 字符）' },
            summary: { type: 'string', description: '主题描述、强制规范正文、知识内容或执行汇总' },
            mandatory: { type: 'boolean', description: '是否为强行检查约束节点' },
            sortOrder: { type: 'number', description: '同级顺序号' },
            sessionIds: { type: 'array', items: { type: 'string' }, description: '可选全量替换关联会话列表' },
            linkSessionId: { type: 'string', description: '可选追加关联的 20 位会话 ID' },
            unlinkSessionId: { type: 'string', description: '可选解除关联的 20 位会话 ID' },
            tags: { type: 'array', items: { type: 'string' }, description: '可选知识标签列表（自动去空去重）' },
            links: { type: 'array', items: { type: 'string' }, description: '可选全量替换双链节点 ID 列表' },
            linkNodeId: { type: 'string', description: '可选双向建链目标节点 ID（同步更新双方 links）' },
            unlinkNodeId: { type: 'string', description: '可选双向解链目标节点 ID（同步移除双方 links）' },
            toolName: { type: 'string', description: '可选关联工具名称（tool 类节点常用）' },
            sourceUrl: { type: 'string', description: '可选知识来源 URL 或引用链接' },
            actor: { type: 'string', description: '可选触发演进的操作方标识（缺省 system）' },
            sessionId: { type: 'string', description: '可选触发演进的 20 位会话 ID' },
          },
          required: ['botId', 'title'],
        },
        run: (toolInput) => {
          const args = toolInput.args;
          /** @type {boolean | undefined} */
          let mandatoryOpt;
          if (typeof args.mandatory === 'boolean') {
            mandatoryOpt = args.mandatory;
          }
          let sessionId = toolInput.session.row.id;                            // 默认采用当前调用会话 ID
          const argSid = recordUtils.readOptionalText({ record: args, key: 'sessionId', trim: true });
          if (argSid !== undefined && argSid.length > 0) {
            sessionId = argSid;
          }
          const saved = thinkingGraphStore.保存思考节点({
            bus,
            data: {
              id: recordUtils.readOptionalText({ record: args, key: 'id', trim: true }),
              botId: recordUtils.readStringField({ record: args, keys: ['botId'] }),
              parentId: recordUtils.readOptionalText({ record: args, key: 'parentId', trim: true }),
              nodeType: 读取可选节点类别(args.nodeType),
              category: recordUtils.readOptionalText({ record: args, key: 'category', trim: true }),
              title: recordUtils.readStringField({ record: args, keys: ['title'] }),
              summary: recordUtils.readOptionalText({ record: args, key: 'summary', trim: true }),
              mandatory: mandatoryOpt,
              sortOrder: 读取可选有限数字({ record: args, key: 'sortOrder' }),
              sessionIds: 读取可选字符串数组({ record: args, key: 'sessionIds' }),
              linkSessionId: recordUtils.readOptionalText({ record: args, key: 'linkSessionId', trim: true }),
              unlinkSessionId: recordUtils.readOptionalText({ record: args, key: 'unlinkSessionId', trim: true }),
              tags: 读取可选字符串数组({ record: args, key: 'tags' }),
              links: 读取可选字符串数组({ record: args, key: 'links' }),
              linkNodeId: recordUtils.readOptionalText({ record: args, key: 'linkNodeId', trim: true }),
              unlinkNodeId: recordUtils.readOptionalText({ record: args, key: 'unlinkNodeId', trim: true }),
              toolName: recordUtils.readOptionalText({ record: args, key: 'toolName', trim: true }),
              sourceUrl: recordUtils.readOptionalText({ record: args, key: 'sourceUrl', trim: true }),
              actor: recordUtils.readOptionalText({ record: args, key: 'actor', trim: true }),
              sessionId,
            },
          });
          knowledgeVaultSync.syncSingleNodeToVault({ bus, node: saved });
          return JSON.stringify(saved);
        },
      },
    ],
    reason: '登记 thinking_graph_upsert_node 工具供内外 AI 维护主题与知识双链',
  });

  // ==================== 3. 登记约束遵守与知识工具引用台账工具（thinking_graph_register_check） ====================
  bus.CallFn({
    from: 'decision',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'thinking_graph_register_check',
        description: '对强行约束、知识卡片或工具节点登记执行检查与调用引用情况（防注意力稀释）',
        owner: 'decision',
        sessionKinds: ['front', 'work'],
        requiredParams: ['nodeId', 'note'],
        parameters: {
          type: 'object',
          properties: {
            botId: { type: 'string', description: '可选归属机器人 ID' },
            nodeId: { type: 'string', description: '目标约束或知识工具节点 ID' },
            sessionId: { type: 'string', description: '关联的 20 位会话编号' },
            actor: { type: 'string', description: '执行方标识（如 external/XiaoHe）' },
            status: { type: 'string', description: 'used | traversed | followed | waived | pending' },
            note: { type: 'string', description: '必填：已遵守情况、引用说明或未遵循理由' },
            orderIndex: { type: 'number', description: '可选单次会话调用轨迹顺序号（非负整数，默认 0）' },
            usageKind: { type: 'string', description: '可选引用检查类别：knowledge | tool | constraint' },
          },
          required: ['nodeId', 'note'],
        },
        run: (toolInput) => {
          const args = toolInput.args;
          let sessionId = toolInput.session.row.id;                            // 默认绑定当前工具所属会话 ID
          const argSid = recordUtils.readOptionalText({ record: args, key: 'sessionId', trim: true });
          if (argSid !== undefined && argSid.length > 0) {
            sessionId = argSid;
          }
          const checked = thinkingGraphStore.登记约束执行({
            bus,
            data: {
              botId: recordUtils.readOptionalText({ record: args, key: 'botId', trim: true }),
              nodeId: recordUtils.readStringField({ record: args, keys: ['nodeId'] }),
              sessionId,
              actor: recordUtils.readOptionalText({ record: args, key: 'actor', trim: true }),
              status: recordUtils.readOptionalText({ record: args, key: 'status', trim: true }),
              note: recordUtils.readStringField({ record: args, keys: ['note'] }),
              orderIndex: 读取可选有限数字({ record: args, key: 'orderIndex' }),
              usageKind: 读取可选检查用途(args.usageKind),
            },
          });
          return JSON.stringify(checked);
        },
      },
    ],
    reason: '登记 thinking_graph_register_check 工具强制 AI 登记规范与知识引用情况',
  });
}
