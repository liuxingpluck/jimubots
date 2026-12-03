// @ts-check
/**
 * 积木 AI 内建工具集统一装配模块（归属 tools 骨架服务）：
 * 1. list_dir / read_file / search_files / write_file / edit_file（对 front 与 work 开放工作区读写与编辑能力）；
 * 2. delete_file（高危删除仅对 work 开放）；
 * 3. create_work_session（仅对默认主人域 front 开放，派生带超时与并发上限管控的 20 位 work 并发子会话）。
 */
import * as fileToolOps from './FileToolOps.js';

/** 前台与工作会话共享的只读及安全写入/编辑类型集合。 */
const SHARED_FILE_SESSION_KINDS = ['front', 'work'];

/** 仅完整工作会话可见的高危删除类型集合。 */
const WORK_ONLY_SESSION_KINDS = ['work'];

/** 仅前台会话可见的派发工作会话类型集合。 */
const FRONT_ONLY_SESSION_KINDS = ['front'];

/** 子工作会话摘要最大保留字符数。 */
const MAX_WORK_SUMMARY_CHARS = 1500;

/** 单个派生工作子会话墙钟超时上限（5 分钟）。 */
const MAX_WORK_SESSION_MS = 5 * 60_000;

/** 单个父会话同时活跃的派生工作子会话上限。 */
const MAX_CONCURRENT_WORK_PER_PARENT = 4;

/** 进程全局同时活跃的派生工作子会话上限。 */
const MAX_GLOBAL_ACTIVE_WORK_SESSIONS = 8;

/** 工作子会话默认最大推理步数上限。 */
const WORK_SESSION_MAX_STEPS = 24;

/**
 * 按父会话 ID 统计当前并发运行中的工作子会话数。
 * @type {Map<string, number>}
 */
const 父会话并发工作数表 = new Map();

/** 进程全局当前活跃的派生工作子会话数。 */
let 全局活跃工作会话数 = 0;

/**
 * 从当前会话读取字符串类型扩展元数据（缺省或非字符串返回兜底值）。
 * @param {{
 *   readonly session: import('../Types.ts').SessionInstance,
 *   readonly key: string,
 *   readonly fallback: string,
 * }} input 会话实例、字段键名与默认回退值。
 * @returns {string} 提取的非空字符串或兜底值。
 */
function 读取扩展文本(input) {
  const raw = input.session.读取扩展数据(input.key);
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return input.fallback;
}

/**
 * 释放单次派生工作会话占用的父会话与全局并发名额。
 * 建议英文：releaseWorkConcurrencySlot
 * @param {{ readonly parentId: string }} input 父会话 20 位编号。
 */
function 释放并发名额(input) {
  if (全局活跃工作会话数 > 0) {
    全局活跃工作会话数 -= 1;
  }
  const curCount = 父会话并发工作数表.get(input.parentId);
  if (curCount === undefined || curCount <= 1) {
    父会话并发工作数表.delete(input.parentId);
    return;
  }
  父会话并发工作数表.set(input.parentId, curCount - 1);
}

/**
 * 格式化派生工作子会话执行结束后的摘要文本。
 * 建议英文：formatWorkSummary
 * @param {{
 *   readonly finalRow: import('../Types.ts').SessionRow,
 *   readonly parentId: string,
 * }} input 子会话最终状态行与父会话编号。
 * @returns {string} 结构化摘要文本。
 */
function 格式化子会话摘要(input) {
  let summary = input.finalRow.reply.trim();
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
    `steps: ${String(input.finalRow.steps)}`,
    `forkFromSessionId: ${input.parentId}`,
    `summary: ${summary}`,
  ].join('\n');
}

/**
 * 校验当前会话是否满足主人域、前台类型与并发扇出约束并创建执行 kind='work' 子会话。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly input: import('../Types.ts').ToolRunInput,
 * }} params 总线门面与当前工具执行入参。
 * @returns {Promise<string>} 子工作会话 20 位 ID、状态与执行结果摘要。
 */
async function 执行创建工作会话(params) {
  const current = params.input.session;
  if (current.row.kind !== 'front') {
    throw new Error('仅前台会话可派生工作会话');
  }
  const rawScope = current.读取扩展数据('scopeKey');
  if (typeof rawScope === 'string' && rawScope.length > 0) {
    throw new Error('访客隔离域无权派生可写工作会话，请联系主人处理');
  }
  if (rawScope !== undefined && rawScope !== null && typeof rawScope !== 'string') {
    throw new Error('会话隔离域字段类型非法，禁止派生工作会话');
  }

  const rawTask = params.input.args.task;
  if (typeof rawTask !== 'string' || rawTask.trim().length === 0) {
    throw new Error('参数 task 不能为空');
  }
  const taskText = rawTask.trim();
  if (params.input.signal.aborted) {
    throw new Error('父会话已停止，取消派生工作会话');
  }

  const parentId = current.row.id;
  let parentActive = 父会话并发工作数表.get(parentId);
  if (parentActive === undefined) {
    parentActive = 0;
  }
  if (parentActive >= MAX_CONCURRENT_WORK_PER_PARENT) {
    throw new Error(`当前会话并发工作子会话数已达上限（${String(MAX_CONCURRENT_WORK_PER_PARENT)}）`);
  }
  if (全局活跃工作会话数 >= MAX_GLOBAL_ACTIVE_WORK_SESSIONS) {
    throw new Error(`全局活跃工作子会话数已达上限（${String(MAX_GLOBAL_ACTIVE_WORK_SESSIONS)}），请稍后重试`);
  }

  const botId = 读取扩展文本({ session: current, key: 'botId', fallback: 'default' });
  const botName = 读取扩展文本({ session: current, key: 'botName', fallback: botId });
  const workspace = 读取扩展文本({ session: current, key: 'workspace', fallback: 'default' });
  const channel = 读取扩展文本({ session: current, key: 'channel', fallback: 'app' });

  /** @type {Record<string, unknown>} */
  const workMeta = {
    botId,
    botName,
    workspace,
    channel,
    forkFromSessionId: parentId,
    maxSteps: WORK_SESSION_MAX_STEPS,
  };

  父会话并发工作数表.set(parentId, parentActive + 1);
  全局活跃工作会话数 += 1;
  try {
    const childSession = params.bus.callFn({
      from: 'tools',
      plugin: 'sessions',
      fn: 'create',
      args: [{ kind: 'work', model: current.row.model, meta: workMeta }],
      reason: '前台会话派生完整 work 20 位并发工作会话并写入 forkFromSessionId 分叉血缘',
    });

    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      timeoutController.abort();
    }, MAX_WORK_SESSION_MS);
    const mergedSignal = AbortSignal.any([params.input.signal, timeoutController.signal]);
    const onMergedAbort = () => {
      if (childSession.row.state !== 'running') return;
      if (params.input.signal.aborted) {
        childSession.stop('父会话已停止');
        return;
      }
      childSession.stop('工作子会话执行超时自动停止（>5 分钟）');
    };
    mergedSignal.addEventListener('abort', onMergedAbort, { once: true });
    try {
      childSession.send(taskText);
      const finalRow = await childSession.run();
      return 格式化子会话摘要({ finalRow, parentId });
    } finally {
      clearTimeout(timeoutTimer);
      mergedSignal.removeEventListener('abort', onMergedAbort);
    }
  } finally {
    释放并发名额({ parentId });
  }
}

/**
 * 构造全部 7 个内建工具定义（全部归属 owner='tools'）。
 * @param {{ readonly bus: import('../Bus.ts').Bus }} deps 总线门面依赖。
 * @returns {import('../Types.ts').ToolSpec[]} 内建工具定义列表。
 */
export function 构造内建工具清单(deps) {
  const bus = deps.bus;
  return [
    {
      name: 'list_dir',
      owner: 'tools',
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
      owner: 'tools',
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
      owner: 'tools',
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
      owner: 'tools',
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
      owner: 'tools',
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
      owner: 'tools',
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
      owner: 'tools',
      description: '从当前前台会话一键创建并执行一个完整 work 并发工作会话（继承工作区与模型并记录分叉血缘）。',
      parameters: {
        type: 'object',
        properties: { task: { type: 'string', description: '交由 work 子会话执行的完整任务说明' } },
        required: ['task'],
      },
      requiredParams: ['task'],
      sessionKinds: FRONT_ONLY_SESSION_KINDS,
      run: (input) => 执行创建工作会话({ bus, input }),
    },
  ];
}
