// @ts-check
/**
 * 积木 AI 会话与工具底层辅助函数集（初始状态行构造、缓存顺位刷新与工具安全执行包装）。
 */
import * as recordUtils from './RecordUtils.js';

/**
 * 依据 CreateSessionOptions 构建初始 SessionRow（过滤原型污染键并归一初始状态）。
 * 建议英文：buildInitialSessionRow
 * @param {string} id 会话唯一 ID。
 * @param {import('../Types.ts').CreateSessionOptions} [options] 创建与恢复选项。
 * @returns {import('../Types.ts').SessionRow} 初始会话状态行快照。
 */
export function 构造初始会话行(id, options) {
  //G 历史种子残留的 running 状态已无存活执行循环，恢复时降级为 idle 防重入死锁。
  /** @type {import('../Types.ts').SessionState} */
  let initialState = options?.seed?.state ?? 'idle';
  if (initialState === 'running') {
    initialState = 'idle';
  }
  const rawMeta = options?.seed?.meta ?? options?.meta;
  /** @type {import('../Types.ts').SessionMeta} */
  const initialMeta = {};  //M 浅拷贝隔离后的扩展元数据
  if (rawMeta !== undefined) {
    for (const [key, value] of Object.entries(rawMeta)) {
      //G 拦截原型污染保留键，防止外部种子数据污染 session.row.meta 原型链。
      if (recordUtils.RESERVED_PROTO_KEYS.has(key)) {
        continue;
      }
      initialMeta[key] = value;
    }
  }
  return {
    id,                                   /** 会话唯一 ID */
    kind: options?.kind ?? 'front',       /** 会话类型（默认 front） */
    model: options?.model ?? '',          /** 绑定模型标识（由配置或调用方显式指定） */
    state: initialState,                  /** 归一化后的初始运行状态 */
    steps: options?.seed?.steps ?? 0,     /** 累计执行步数 */
    reply: options?.seed?.reply ?? '',    /** 最近一轮最终回复或终止原因 */
    meta: initialMeta,                    /** 插件扩展元数据 */
  };
}

/**
 * 刷新 Map 条目的最近使用缓存顺序（删后重插移到队尾）。
 * 建议英文：refreshCacheOrder
 * @template K, V
 * @param {Map<K, V>} map 目标 Map 容器。
 * @param {K} key 键。
 * @param {V} value 值。
 */
export function 刷新缓存顺序(map, key, value) {
  map.delete(key);
  map.set(key, value);
}

/**
 * 校验工具必填参数并安全执行工具回调，异常收敛为 isError 结果。
 * 建议英文：runToolSafely
 * @param {readonly string[] | undefined} requiredParams 必填参数名列表。
 * @param {import('../Types.ts').ToolCall} toolCall 工具调用载荷。
 * @param {() => Promise<string> | string} runner 工具实际执行回调。
 * @returns {Promise<import('../Types.ts').ToolOutcome>} 收敛后的工具执行结果。
 */
export async function 安全执行工具(requiredParams, toolCall, runner) {
  for (const paramName of requiredParams ?? []) {
    //G 缺失必填参数时直接收敛为错误结果，避免进入工具本体抛出未校验异常。
    if (toolCall.arguments[paramName] === undefined) {
      return { text: `参数校验失败：缺少必填字段 ${paramName}`, isError: true };
    }
  }
  try {
    const outputText = await runner();
    return { text: outputText, isError: false };
  } catch (error) {
    //G 工具本体抛出的异常统一收敛为 isError，防止单个工具故障拖垮会话主循环。
    return { text: `出错：${recordUtils.getErrorMessage(error)}`, isError: true };
  }
}
