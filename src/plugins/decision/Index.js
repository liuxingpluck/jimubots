// @ts-check
/**
 * 积木 AI 实时语音、会话地图智能决策与层次化知识库插件（Cordis Service: decision，插件名 decision）：
 * 1. 核心职责：结合说话转写与会话地图节点进行快速意图判定，并统一对外提供思考图与知识库文档/Vault 同步接口；
 * 2. 协作拆分：动作派发在 VoiceDecisionActions.js，思考图存储/扩展/工具在 ThinkingGraph*，
 *    Obsidian 文件夹镜像在 KnowledgeVaultSync.js 与 KnowledgeVaultFsHelper.js；
 * 3. 核心类：Decision（及静态能力声明 Decision.manifest）。
 */
import * as cordis from 'cordis';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as promptHelper from './DecisionPromptHelper.js';
import * as vaultFs from './KnowledgeVaultFsHelper.js';
import * as knowledgeVaultSync from './KnowledgeVaultSync.js';
import * as thinkingGraphStore from './ThinkingGraphStore.js';
import * as thinkingGraphTools from './ThinkingGraphTools.js';
import * as voiceActions from './VoiceDecisionActions.js';

/** 注入给决策模型的最近会话地图节点数上限。 */
const MAX_CONTEXT_NODES = 12;

/** 决策模型单次输出最大 Token 上限。 */
const DECISION_MAX_TOKENS = 420;

/**
 * Cordis 实时语音、会话地图决策与层次化知识库服务。
 * 调用方：由 src/plugins/Index.js 挂载，供 ch_web_api 经 Bus 调用。
 */
export class Decision extends cordis.Service {
  /** 声明前置依赖服务。 */
  static inject = ['resources', 'tools', 'store', 'sessions', 'sessionStore', 'model', 'bots'];

  /**
   * 插件自声明能力清单：导出决策判定、思考图管理与知识库/Obsidian Vault 同步接口。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'decision',                                                          /** 插件唯一名称 */
    serviceKey: 'decision',                                                    /** 挂载到 Cordis 的服务键名 */
    summary: '结合实时语音转写与思考图节点进行意图判定、约束登记与知识库同步', /** 插件核心职责 */
    inject: ['resources', 'tools', 'store', 'sessions', 'sessionStore', 'model', 'bots'], /** 前置依赖服务清单 */
    emits: [],                                                                 /** 本插件不主动发新事件 */
    listens: [],                                                               /** 按需经 service 调用，不监听事件 */
    exports: [
      { name: 'evaluateUtterance', kind: 'method', description: '结合语音文本与地图节点评估并执行对应操作' },
      { name: 'listActionNames', kind: 'method', description: '返回当前决策插件支持的全部注册动作名清单' },
      { name: 'getThinkingGraph', kind: 'method', description: '查询指定机器人的思考图主题、约束与登记记录' },
      { name: 'upsertThinkingNode', kind: 'method', description: '新建或更新思考图主题、强行约束或执行分支节点' },
      { name: 'deleteThinkingNode', kind: 'method', description: '级联删除指定思考图节点及全部子分支' },
      { name: 'registerThinkingCheck', kind: 'method', description: '登记强行约束遵守或豁免原因检查记录' },
      { name: 'listKnowledgeDocs', kind: 'method', description: '查询层次化知识库文档列表与分类标签汇总' },
      { name: 'getKnowledgeDoc', kind: 'method', description: '读取单个知识库文档详情及直属子文档' },
      { name: 'upsertKnowledgeDoc', kind: 'method', description: '新建或更新知识库文档并自动镜像到磁盘仓库' },
      { name: 'batchImportKnowledge', kind: 'method', description: '批量幂等导入树形知识文档并自动脱敏镜像磁盘' },
      { name: 'syncKnowledgeDiskVault', kind: 'method', description: '全量同步知识库节点到原生 Obsidian 文件夹仓库' },
    ],                                                                         /** 对外暴露服务白名单 */
  };

  /**
   * 构造决策插件并建立动作处理器注册表、思考图表与思考图工具。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} config 总线依赖配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'decision');
    /** @private @readonly @type {import('../../Bus.ts').Bus} */
    this.bus = config.bus;
    /** @private @readonly */
    this.actionHandlers = voiceActions.创建标准动作表({ bus: this.bus });
    thinkingGraphStore.初始化思考图表({ bus: this.bus });
    thinkingGraphTools.注册思考图工具({ bus: this.bus });
  }

  /**
   * 查询已注册决策动作名称清单。
   * @returns {readonly string[]} 支持的动作名称只读列表。
   */
  listActionNames() {
    return [...promptHelper.REGISTERED_ACTIONS];
  }

  /**
   * 查询指定机器人的思考图主题、强行约束、执行分支与遵守登记历史。
   * @param {{ readonly botId: string }} input 目标机器人查询对象。
   * @returns {import('../../types/Types.ts').ThinkingGraphResult} 思考图完整快照。
   */
  getThinkingGraph(input) {
    return thinkingGraphStore.查询思考图({ bus: this.bus, botId: input.botId });
  }

  /**
   * 新建或更新思考图节点（中心主题 / 强行约束 / 执行分支 / 知识卡），并同步原生 Obsidian Markdown。
   * @param {import('../../types/Types.ts').UpsertThinkingNodeInput} input 节点写入对象。
   * @returns {import('../../types/Types.ts').ThinkingNodeRecord} 保存后的思考节点。
   */
  upsertThinkingNode(input) {
    const saved = thinkingGraphStore.保存思考节点({ bus: this.bus, data: input });
    knowledgeVaultSync.syncSingleNodeToVault({ bus: this.bus, node: saved });
    return saved;
  }

  /**
   * 级联删除思考图节点及其子分支与关联检查记录，并同步移除磁盘知识库镜像文件。
   * @param {{ readonly nodeId: string }} input 待删除节点 ID 对象。
   * @returns {{ readonly deletedIds: string[] }} 已删除节点 ID 列表。
   */
  deleteThinkingNode(input) {
    let targetBotId = '';
    const cleanId = input.nodeId.trim();
    if (cleanId.length > 0) {
      const targetRow = this.bus.CallFn({
        from: 'decision', plugin: 'store', fn: 'queryOne',
        args: [{ sql: 'SELECT bot_id FROM thinking_nodes WHERE id = ?', params: [cleanId] }],
        reason: '删除节点前读取归属机器人以同步清理磁盘知识库文件',
      });
      if (targetRow !== undefined) {
        targetBotId = recordUtils.readStringField({ record: targetRow, keys: ['bot_id'] });
      }
    }
    const outcome = thinkingGraphStore.删除思考节点({ bus: this.bus, nodeId: input.nodeId });
    if (targetBotId.length > 0 && outcome.deletedIds.length > 0) {
      knowledgeVaultSync.removeNodeFilesFromVault({
        bus: this.bus,
        botId: targetBotId,
        nodeIds: outcome.deletedIds,
      });
    }
    return outcome;
  }

  /**
   * 登记强行约束执行检查情况（必须提供已遵循或未遵循说明，解决注意力稀释）。
   * @param {import('../../types/Types.ts').RegisterThinkingCheckInput} input 登记检查对象。
   * @returns {import('../../types/Types.ts').ThinkingCheckRecord} 落盘后的检查记录。
   */
  registerThinkingCheck(input) {
    return thinkingGraphStore.登记约束执行({ bus: this.bus, data: input });
  }

  /**
   * 查询层次化知识库文档列表（支持跨机器人与多维过滤）。
   * @param {import('../../types/Types.ts').KnowledgeListQuery} [query] 查询过滤参数对象。
   * @returns {import('../../types/Types.ts').KnowledgeListResult} 知识库文档查询快照。
   */
  listKnowledgeDocs(query) {
    return vaultFs.listKnowledgeDocs({ bus: this.bus, query });
  }

  /**
   * 读取单个知识库文档详情与直属子节点列表。
   * @param {{ readonly id: string }} input 目标文档 ID 对象。
   * @returns {import('../../types/Types.ts').KnowledgeDocDetail | undefined} 文档详情与子列表。
   */
  getKnowledgeDoc(input) {
    return vaultFs.getKnowledgeDoc({ bus: this.bus, id: input.id });
  }

  /**
   * 创建或更新单条知识库文档并自动同步原生 Obsidian Markdown 文件。
   * @param {import('../../types/Types.ts').UpsertKnowledgeDocInput} input 知识文档写入参数。
   * @returns {import('../../types/Types.ts').ThinkingNodeRecord} 保存后的文档节点记录。
   */
  upsertKnowledgeDoc(input) {
    return knowledgeVaultSync.upsertKnowledgeDoc({ bus: this.bus, data: input });
  }

  /**
   * 批量幂等导入树形知识文档并自动脱敏凭据后镜像到磁盘仓库。
   * @param {import('../../types/Types.ts').KnowledgeBatchImportInput} input 批量导入参数。
   * @returns {import('../../types/Types.ts').KnowledgeBatchImportResult} 批量导入统计回执。
   */
  batchImportKnowledge(input) {
    return knowledgeVaultSync.batchImportKnowledgeNodes({ bus: this.bus, input });
  }

  /**
   * 触发全量或指定机器人知识库节点向原生 Obsidian Markdown 文件夹仓库同步。
   * @param {{ readonly botId?: string }} [input] 可选机器人 ID 对象。
   * @returns {import('../../types/Types.ts').KnowledgeSyncVaultResult} 同步回执摘要。
   */
  syncKnowledgeDiskVault(input = {}) {
    return knowledgeVaultSync.syncAllNodesToVault({ bus: this.bus, botId: input.botId });
  }

  /**
   * 结合实时语音转写与会话地图节点快照执行单次决策判定并派发动作。
   * 调用方：由 src/plugins/ch_web_api/VoiceDecisionRoutes.js 经 bus.callFn 调用。
   * @param {import('../../types/Types.ts').DecisionEvaluateInput} input 机器人 ID、语音转写文本与可选活跃节点/模型。
   * @returns {Promise<import('../../types/Types.ts').DecisionEvaluateResult>} 决策动作与变更回执。
   */
  async evaluateUtterance(input) {
    const transcript = input.transcript.trim();
    if (transcript.length === 0) {
      return { ok: true, action: 'hold', reason: '空白语音输入，保持等待', mutated: false };
    }

    let botId = 'assistant';
    if (typeof input.botId === 'string' && input.botId.trim().length > 0) botId = input.botId.trim();
    const decisionModel = voiceActions.解析决策模型标识({
      bus: this.bus,
      botId,
      explicitModel: input.model,
    });
    if (decisionModel.length === 0) {
      return { ok: false, action: 'hold', reason: '未找到可用的决策大模型供应商', mutated: false };
    }

    const mapResult = await this.bus.CallFn({
      from: 'decision', plugin: 'sessionStore', fn: 'buildSessionMap',
      args: [{ botId, limit: MAX_CONTEXT_NODES, includeArchived: false }],
      reason: '读取近期会话地图节点供决策模型理解父子脉络',
    });
    const compactNodes = mapResult.nodes.map((node) => ({
      id: recordUtils.readStringField({ record: node, keys: ['id'] }),
      title: recordUtils.readStringField({ record: node, keys: ['title'] }),
      state: recordUtils.readStringField({ record: node, keys: ['state'] }),
      struck: node.struck === true,
      forkFromSessionId: node.forkFromSessionId,
      promptPreview: recordUtils.readStringField({ record: node, keys: ['promptPreview'] }).slice(0, 60),
    }));

    let activeNodeLine = '无';
    if (typeof input.activeSessionId === 'string' && input.activeSessionId.trim().length > 0) {
      activeNodeLine = input.activeSessionId.trim();
    }
    const userPrompt = [
      `当前机器人：${botId}`,
      `当前地图选中节点 ID：${activeNodeLine}`,
      `近期地图节点列表（共 ${String(compactNodes.length)} 个）：`,
      JSON.stringify(compactNodes),
      '',
      `用户刚说的话：「${transcript}」`,
    ].join('\n');

    const rawDecision = await this.bus.CallFn({
      from: 'decision', plugin: 'model', fn: 'completeSimple',
      args: [{
        model: decisionModel,
        systemPrompt: promptHelper.DECISION_SYSTEM_PROMPT,
        userPrompt,
        maxTokens: DECISION_MAX_TOKENS,
      }],
      reason: '调用快速大模型分析语音转写文本应触发何种地图与会话动作',
    });

    const parsed = promptHelper.解析模型决策结果({ rawText: rawDecision, fallbackTranscript: transcript });
    const resolvedTargetId = voiceActions.匹配目标节点编号({
      rawTargetId: parsed.targetSessionId,
      activeSessionId: input.activeSessionId,
      nodes: mapResult.nodes,
    });
    const handler = this.actionHandlers.get(parsed.action);
    if (handler === undefined) {
      return { ok: true, action: 'hold', reason: parsed.reason, mutated: false };
    }

    const execOutcome = await handler({
      botId,
      targetSessionId: resolvedTargetId,
      title: parsed.title,
      prompt: parsed.prompt,
      note: parsed.note,
      struckReason: parsed.struckReason,
      aiPosition: parsed.aiPosition,
    });

    let targetIdOut;
    if (resolvedTargetId.length > 0) targetIdOut = resolvedTargetId;
    return {
      ok: true,
      action: parsed.action,
      reason: parsed.reason,
      targetSessionId: targetIdOut,
      createdSessionId: execOutcome.createdSessionId,
      updatedSessionId: execOutcome.updatedSessionId,
      mutated: execOutcome.mutated,
    };
  }
}
