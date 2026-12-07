// @ts-check
/**
 * 积木 AI 内建工具定义清单（归属 plugins/builtin-tools 插件目录）：
 * 1. list_dir / read_file / search_files / write_file / edit_file（对 front 与 work 开放）；
 * 2. delete_file（仅对 work 会话开放）；
 * 3. create_work_session（仅对 front 会话开放，一键派生完整 work 20 位并发子会话）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as modelCapabilities from '../ch_web_api/ModelCapabilitiesHelper.js';
import * as commandToolOp from './CommandToolOp.js';
import * as fileToolOps from './FileToolOps.js';
import * as memoryCompanionOps from './MemoryCompanionOps.js';

/** 前台与工作会话共享的只读及安全写入/编辑类型集合。 */
const SHARED_FILE_SESSION_KINDS = ['front', 'work'];

/** 仅完整工作会话可见的高危删除类型集合。 */
const WORK_ONLY_SESSION_KINDS = ['work'];

/** 仅前台会话可见的派发工作会话类型集合。 */
const FRONT_ONLY_SESSION_KINDS = ['front'];

/** 子工作会话摘要最大保留字符数。 */
const MAX_WORK_SUMMARY_CHARS = 1500;

/**
 * 格式化派生工作子会话执行结束后的摘要文本。
 * 建议英文：formatWorkSummary
 * @param {{
 *   readonly finalRow: import('../../types/Types.ts').SessionRow,
 *   readonly parentId: string,
 *   readonly thinkingEffort: import('../../types/Types.ts').ThinkingEffort,
 * }} input 子会话结果、父会话编号与思考强度。
 * @returns {string} 结构化摘要文本。
 */
function 格式化子会话摘要(input) {
  let summary = input.finalRow.reply.trim();                                   // 子会话执行最终回复正文
  if (summary.length === 0) {
    summary = '（无文本摘要）';
  }
  if (summary.length > MAX_WORK_SUMMARY_CHARS) {
    summary = `${summary.slice(0, MAX_WORK_SUMMARY_CHARS)}…`;
  }
  return [
    '工作子会话执行完成：',
    `sessionId: ${input.finalRow.id}`,
    `kind: ${input.finalRow.kind}`,
    `state: ${input.finalRow.state}`,
    `思考强度：${input.thinkingEffort}`,
    `steps: ${String(input.finalRow.steps)}`,
    `forkFromSessionId: ${input.parentId}`,
    `summary: ${summary}`,
  ].join('\n');
}

/**
 * 由当前 front 会话一键创建并执行一个完整 kind='work' 20 位并发工作会话。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly input: import('../../types/Types.ts').ToolRunInput,
 * }} params 总线门面与工具调用入参。
 * @returns {Promise<string>} 子工作会话执行摘要。
 */
async function 执行创建工作会话(params) {

  //==========================================================
  //  1. 校验会话类型、任务正文与父会话中止信号
  //==========================================================
  const current = params.input.session;                                        // 发起派生的当前前台会话
  if (current.row.kind !== 'front') {
    throw new Error('仅前台会话可派生工作会话');
  }
  const rawTask = params.input.args.task;                                      // 待执行任务说明文本
  if (typeof rawTask !== 'string' || rawTask.trim().length === 0) {
    throw new Error('参数 task 不能为空');
  }
  if (params.input.signal.aborted) {
    throw new Error('父会话已停止，取消派生工作会话');
  }

  //==========================================================
  //  2. 继承上下文元数据并经 sessions 创建 work 并发子会话
  //==========================================================
  const parentId = current.row.id;                                             // 父会话 20 位唯一编号
  const botId = recordUtils.readNonEmptyText({ value: current.读取扩展数据('botId'), fallback: 'default' });
  const botName = recordUtils.readNonEmptyText({ value: current.读取扩展数据('botName'), fallback: botId });
  let workspace = current.getWorkspaceId();
  if (workspace.length === 0) {
    workspace = 'default';
  }
  const channel = recordUtils.readNonEmptyText({ value: current.读取扩展数据('channel'), fallback: 'app' });
  let thinkingEffort = recordUtils.normalizeThinkingEffort({
    value: params.input.args.thinkingEffort,
  });
  if (thinkingEffort === 'default') {
    const config = params.bus.ReadVal({
      from: 'builtin-tools',
      plugin: 'resources',
      key: 'config',
      reason: '读取配置快照按目标模型解析后台 work 子会话次高思考强度',
    });
    const resolvedDefault = modelCapabilities.resolveCachedDefaultThinkingLevel({
      config,
      fullModel: current.row.model,
    });
    if (resolvedDefault !== '') {
      thinkingEffort = resolvedDefault;
    }
    if (resolvedDefault === '') {
      const capInfo = modelCapabilities.inspectCachedModelThinking({
        config,
        fullModel: current.row.model,
      });
      // 未命中显式能力声明的常规直连模型（如离线测试模型）继续保留 high 兜底。
      if (!capInfo.hasExplicitSpec) {
        thinkingEffort = 'high';
      }
    }
  }
  const childMeta = {
    botId,
    botName,
    workspace,
    workspaceId: workspace,
    channel,
    forkFromSessionId: parentId,
    thinkingEffort,
  };
  const childSession = params.bus.CallFn({
    from: 'builtin-tools',
    plugin: 'sessions',
    fn: 'create',
    args: [{
      kind: 'work',
      model: current.row.model,
      thinkingEffort,
      originBotId: botId,
      currentBotId: botId,
      handledBotIds: [botId],
      meta: childMeta,
    }],
    reason: '前台会话派生完整 work 20 位并发工作会话并写入 forkFromSessionId 分叉血缘',
  });

  //==========================================================
  //  3. 投递任务正文、级联父会话中止信号、运行子会话主循环并汇总结构化摘要
  //==========================================================
  childSession.send(rawTask.trim());
  if (params.input.signal.aborted) {
    throw new Error('父会话已停止，取消派生工作会话');
  }

  /**
   * 在父会话主动中止时级联停止仍在运行的后台 work 子会话。
   */
  const onParentAbort = () => {
    if (childSession.row.state !== 'archived') {
      try {
        childSession.stop('父会话已停止');
      } catch {
        // 忽略子会话已停机或归档引起的重复停机异常。
      }
    }
  };
  params.input.signal.addEventListener('abort', onParentAbort, { once: true });
  /** 子会话运行收工后的状态行 @type {import('../../types/Types.ts').SessionRow} */
  let finalRow;
  try {
    finalRow = await childSession.run();
  } finally {
    params.input.signal.removeEventListener('abort', onParentAbort);
  }
  return 格式化子会话摘要({ finalRow, parentId, thinkingEffort });
}

/**
 * 构造全部 8 个内建工具定义（全部归属 owner='builtin-tools'，含受控 CLI 命令执行工具 run_command）。
 * 调用方：由 src/plugins/builtin-tools/Index.js 的 BuiltinTools.constructor 调用。
 * 建议英文：buildBuiltinToolSpecs
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly approvalStore: import('./CommandApprovalStore.js').CommandApprovalStore,
 * }} deps 总线门面与命令审核状态机依赖。
 * @returns {import('../../types/Types.ts').ToolSpec[]} 内建工具定义列表。
 */
export function 构造内建工具清单(deps) {
  const bus = deps.bus;
  const approvalStore = deps.approvalStore;
  return [
    {
      name: 'list_dir',
      owner: 'builtin-tools',
      description: '列出当前会话绑定工作区内指定目录（默认根目录）的直接子目录与文件。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '可选：相对工作区根目录的目录路径（默认 .）' } },
        required: [],
      },
      sessionKinds: SHARED_FILE_SESSION_KINDS,
      run: (input) => fileToolOps.执行列出目录({ bus, session: input.session, args: input.args, signal: input.signal }),
    },
    {
      name: 'read_file',
      owner: 'builtin-tools',
      description: '读取工作区内纯文本文件内容（≤1MB，支持可选 startLine/endLine 行号切片）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作区根目录的文件路径' },
          startLine: { type: 'integer', description: '可选：起始行号（1 基）' },
          endLine: { type: 'integer', description: '可选：结束行号（1 基）' },
        },
        required: ['path'],
      },
      requiredParams: ['path'],
      sessionKinds: SHARED_FILE_SESSION_KINDS,
      run: (input) => fileToolOps.执行读取文件({ bus, session: input.session, args: input.args, signal: input.signal }),
    },
    {
      name: 'search_files',
      owner: 'builtin-tools',
      description: '在工作区内按字面量精确检索文本内容（最多返回 200 条命中，跳过敏感与二进制文件）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要检索的纯文本关键词' },
          path: { type: 'string', description: '可选：限定的相对子目录或文件路径（默认 .）' },
        },
        required: ['query'],
      },
      requiredParams: ['query'],
      sessionKinds: SHARED_FILE_SESSION_KINDS,
      run: (input) => fileToolOps.执行搜索文件({ bus, session: input.session, args: input.args, signal: input.signal }),
    },
    {
      name: 'write_file',
      owner: 'builtin-tools',
      description: '原子写入或创建工作区纯文本文件（≤1MB，对 front 与 work 会话开放）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作区根目录的目标文件路径' },
          content: { type: 'string', description: '完整文件内容文本' },
        },
        required: ['path', 'content'],
      },
      requiredParams: ['path', 'content'],
      sessionKinds: SHARED_FILE_SESSION_KINDS,
      run: (input) => fileToolOps.执行写入文件({ bus, session: input.session, args: input.args, signal: input.signal }),
    },
    {
      name: 'edit_file',
      owner: 'builtin-tools',
      description: '对工作区纯文本文件执行唯一匹配片段的精确替换（对 front 与 work 会话开放）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对工作区根目录的目标文件路径' },
          oldText: { type: 'string', description: '文件中必须唯一存在的原文本片段' },
          newText: { type: 'string', description: '替换后的新文本内容' },
        },
        required: ['path', 'oldText', 'newText'],
      },
      requiredParams: ['path', 'oldText', 'newText'],
      sessionKinds: SHARED_FILE_SESSION_KINDS,
      run: (input) => fileToolOps.执行编辑文件({ bus, session: input.session, args: input.args, signal: input.signal }),
    },
    {
      name: 'delete_file',
      owner: 'builtin-tools',
      description: '删除工作区内的普通文件，拒绝删除根目录、目录或符号链接（仅限 work 会话使用）。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对工作区根目录的文件路径' } },
        required: ['path'],
      },
      requiredParams: ['path'],
      sessionKinds: WORK_ONLY_SESSION_KINDS,
      run: (input) => fileToolOps.执行删除文件({ bus, session: input.session, args: input.args, signal: input.signal }),
    },
    {
      name: 'create_work_session',
      owner: 'builtin-tools',
      description: '从当前前台会话一键创建并执行一个完整 work 并发工作会话（继承工作区与模型并记录分叉血缘）。',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '交由 work 子会话执行的完整任务说明' },
          thinkingEffort: {
            type: 'string',
            enum: ['none', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
            description: '可选：后台 work 会话的思考强度，未指定时默认取目标模型最高档之下的第二档（次高档）',
          },
        },
        required: ['task'],
      },
      requiredParams: ['task'],
      sessionKinds: FRONT_ONLY_SESSION_KINDS,
      run: (input) => 执行创建工作会话({ bus, input }),
    },
    {
      name: 'run_command',
      owner: 'builtin-tools',
      description: '在当前会话工作区内受控执行一条 CLI / Bash 命令（审核确认模式下会弹审核卡片请求用户允许；高危系统破坏命令恒拦截）。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '待执行的 CLI / Bash 单条命令文本' },
          cwd: { type: 'string', description: '可选：相对工作区根目录的执行子目录（默认 .）' },
          reason: { type: 'string', description: '可选：向用户说明为何需要执行此命令（展示在审核卡片上）' },
          timeoutMs: { type: 'integer', description: '可选：超时上限毫秒数（默认 30000，最大 120000）' },
        },
        required: ['command'],
      },
      requiredParams: ['command'],
      sessionKinds: SHARED_FILE_SESSION_KINDS,
      run: (input) => commandToolOp.执行命令({
        bus,
        approvalStore,
        session: input.session,
        args: input.args,
        signal: input.signal,
      }),
    },
    ...memoryCompanionOps.构造记忆与陪伴工具清单({ bus }),
  ];
}
