// @ts-check
/**
 * 积木 AI 会话与工具底层辅助函数集（初始状态行构造、多 Bot 归属规整、缓存顺位刷新与工具安全执行包装）。
 */
import * as recordUtils from './RecordUtils.js';

/**
 * 将未知列表规整为去重保序的非空字符串数组，并可追加必含项。
 * @param {{ readonly rawList: unknown, readonly ensureIds?: readonly string[] }} input 原始列表与必含 ID 列表。
 * @returns {string[]} 去重保序的机器人 ID 数组。
 */
export function 规整去重标识列表(input) {
  /** @type {string[]} */
  const result = [];
  const seen = new Set();
  if (Array.isArray(input.rawList)) {
    for (const item of input.rawList) {
      if (typeof item !== 'string') {
        continue;
      }
      const clean = item.trim();
      if (clean.length > 0 && !seen.has(clean)) {
        seen.add(clean);
        result.push(clean);
      }
    }
  }
  if (input.ensureIds !== undefined) {
    for (const id of input.ensureIds) {
      const clean = id.trim();
      if (clean.length > 0 && !seen.has(clean)) {
        seen.add(clean);
        result.push(clean);
      }
    }
  }
  return result;
}

/**
 * 从多个候选取值中读取第一个非空字符串（去除首尾空白）。
 * @param {readonly unknown[]} candidates 候选值列表。
 * @returns {string} 命中的首个非空字符串，否则返回空串。
 */
function 读取首个非空文本(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return '';
}

/**
 * 依据 CreateSessionOptions 构建初始 SessionRow（过滤原型污染键、归一人多 Bot 三列与初始状态）。
 * 建议英文：buildInitialSessionRow
 * @param {{
 *   readonly id: string,
 *   readonly options?: import('../Types.ts').CreateSessionOptions,
 * }} input 会话唯一 ID 与可选创建/恢复参数。
 * @returns {import('../Types.ts').SessionRow} 初始会话状态行快照。
 */
export function 构造初始会话行(input) {
  const id = input.id;
  const options = input.options;
  /** @type {import('../Types.ts').SessionState} */
  let initialState = 'idle';
  if (options !== undefined && options.seed !== undefined && options.seed.state !== undefined) {
    initialState = options.seed.state;
  }
  // 历史种子残留的 running 状态已无存活执行循环，恢复时降级为 idle 防重入死锁。
  if (initialState === 'running') {
    initialState = 'idle';
  }

  /** @type {Record<string, unknown> | undefined} */
  let rawMeta;
  if (options !== undefined) {
    rawMeta = options.meta;
    if (options.seed !== undefined && options.seed.meta !== undefined) {
      rawMeta = options.seed.meta;
    }
  }

  /** @type {import('../Types.ts').SessionMeta} */
  const initialMeta = {};
  if (rawMeta !== undefined) {
    for (const [key, value] of Object.entries(rawMeta)) {
      // 拦截原型污染保留键，防止外部种子数据污染 session.row.meta 原型链。
      if (recordUtils.RESERVED_PROTO_KEYS.has(key)) {
        continue;
      }
      initialMeta[key] = value;
    }
  }

  let sessionKind = 'front';
  if (options !== undefined && options.kind !== undefined) {
    sessionKind = options.kind;
  }
  let sessionModel = '';
  if (options !== undefined && options.model !== undefined) {
    sessionModel = options.model;
  }
  let initialSteps = 0;
  if (options !== undefined && options.seed !== undefined && options.seed.steps !== undefined) {
    initialSteps = options.seed.steps;
  }
  let initialReply = '';
  if (options !== undefined && options.seed !== undefined && options.seed.reply !== undefined) {
    initialReply = options.seed.reply;
  }

  let optOrigin;
  let optCurrent;
  let optHandled;
  let seedOrigin;
  let seedCurrent;
  let seedHandled;
  if (options !== undefined) {
    optOrigin = options.originBotId;
    optCurrent = options.currentBotId;
    optHandled = options.handledBotIds;
    if (options.seed !== undefined) {
      seedOrigin = options.seed.originBotId;
      seedCurrent = options.seed.currentBotId;
      seedHandled = options.seed.handledBotIds;
    }
  }
  const metaBotId = initialMeta.botId;
  const originBotId = 读取首个非空文本([optOrigin, seedOrigin, initialMeta.originBotId, metaBotId]);
  const currentBotId = 读取首个非空文本([optCurrent, seedCurrent, initialMeta.currentBotId, metaBotId, originBotId]);
  let rawHandled = initialMeta.handledBotIds;
  if (seedHandled !== undefined) {
    rawHandled = seedHandled;
  }
  if (optHandled !== undefined) {
    rawHandled = optHandled;
  }
  const handledBotIds = 规整去重标识列表({
    rawList: rawHandled,
    ensureIds: [originBotId, currentBotId],
  });
  if (originBotId.length > 0) initialMeta.originBotId = originBotId;
  if (currentBotId.length > 0) initialMeta.currentBotId = currentBotId;
  if (handledBotIds.length > 0) initialMeta.handledBotIds = [...handledBotIds];

  return {
    id,                       /** 会话唯一 ID */
    kind: sessionKind,        /** 会话类型（默认 front） */
    model: sessionModel,      /** 绑定模型标识（由配置或调用方显式指定） */
    state: initialState,      /** 归一化后的初始运行状态 */
    steps: initialSteps,      /** 累计执行步数 */
    reply: initialReply,      /** 最近一轮最终回复或终止原因 */
    originBotId,              /** 来源机器人 ID */
    currentBotId,             /** 当前处理机器人 ID */
    handledBotIds,            /** 历史处理机器人 ID 列表 */
    meta: initialMeta,        /** 插件扩展元数据 */
  };
}

/**
 * 刷新 Map 条目的最近使用缓存顺序（删后重插移到队尾）。
 * 建议英文：refreshCacheOrder
 * @template K, V
 * @param {{ readonly map: Map<K, V>, readonly key: K, readonly value: V }} input 目标 Map 容器与键值对。
 */
export function 刷新缓存顺序(input) {
  input.map.delete(input.key);
  input.map.set(input.key, input.value);
}

/**
 * 校验工具必填参数并安全执行工具回调，异常收敛为 isError 结果。
 * 建议英文：runToolSafely
 * @param {{
 *   readonly requiredParams: readonly string[] | undefined,
 *   readonly toolCall: import('../Types.ts').ToolCall,
 *   readonly runner: () => Promise<string> | string,
 * }} input 必填参数列表、工具调用载荷与执行回调。
 * @returns {Promise<import('../Types.ts').ToolOutcome>} 收敛后的工具执行结果。
 */
export async function 安全执行工具(input) {
  if (input.requiredParams !== undefined) {
    for (const paramName of input.requiredParams) {
      // 缺失必填参数时直接收敛为错误结果，避免进入工具本体抛出未校验异常。
      if (input.toolCall.arguments[paramName] === undefined) {
        return { text: `参数校验失败：缺少必填字段 ${paramName}`, isError: true };
      }
    }
  }
  try {
    const outputText = await input.runner();
    return { text: outputText, isError: false };
  } catch (error) {
    // 工具本体抛出的异常统一收敛为 isError，防止单个工具故障拖垮会话主循环。
    return { text: `出错：${recordUtils.getErrorMessage(error)}`, isError: true };
  }
}
