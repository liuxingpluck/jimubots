/**
 * src8 会话与工具底层辅助函数集（初始状态行构造、LRU 排序与工具安全执行包装）。
 */
import type * as cordis from 'cordis';
import type {
  CreateSessionOptions,
  SessionMeta,
  SessionRow,
  SessionState,
  ToolCall,
  ToolOutcome,
} from '../Types.ts';
import * as recordUtils from './RecordUtils.ts';

/**
 * 以 first 语义异步派发 Cordis 事件：按监听顺序逐一执行，首个返回真值即短路收口。
 * @param ctx Cordis 上下文容器。
 * @param eventName 目标事件名称。
 * @param args 传递给监听函数的参数列表。
 * @returns 若有任意监听者返回真值收口则返回 true，否则返回 false。
 */
export async function dispatchFirst<K extends keyof cordis.Events>(
  ctx: cordis.Context,
  eventName: K,
  ...args: Parameters<cordis.Events[K]>
): Promise<boolean> {
  const result: unknown = await ctx.serial(eventName, ...args);
  return result !== undefined && result !== false;
}

/**
 * 依据 CreateSessionOptions 构建初始 SessionRow（过滤原型污染键并归一初始状态）。
 * @param id 会话唯一 ID。
 * @param options 创建与恢复选项。
 * @returns 初始会话状态行快照。
 */
export function buildInitialSessionRow(id: string, options?: CreateSessionOptions): SessionRow {
  //G 历史种子残留的 running 状态已无存活执行循环，恢复时降级为 idle 防重入死锁。
  let initialState: SessionState = options?.seed?.state ?? 'idle';
  if (initialState === 'running') {
    initialState = 'idle';
  }
  const rawMeta = options?.seed?.meta ?? options?.meta;
  const initialMeta: SessionMeta = {};  //M 浅拷贝隔离后的扩展元数据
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
    id,                                 /** 会话唯一 ID */
    kind: options?.kind ?? 'front',     /** 会话类型（默认 front） */
    model: options?.model ?? '',        /** 绑定模型标识（由配置或调用方显式指定） */
    state: initialState,                /** 归一化后的初始运行状态 */
    steps: options?.seed?.steps ?? 0,   /** 累计执行步数 */
    reply: options?.seed?.reply ?? '',  /** 最近一轮最终回复或终止原因 */
    meta: initialMeta,                  /** 插件扩展元数据 */
  };
}

/**
 * 刷新 Map 条目的 LRU 访问顺序（移到队尾）。
 * @param map 目标 Map 容器。
 * @param key 键。
 * @param value 值。
 */
export function touchLru<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
}

/**
 * 校验工具必填参数并安全执行工具回调，异常收敛为 isError 结果。
 * @param requiredParams 必填参数名列表。
 * @param toolCall 工具调用载荷。
 * @param runner 工具实际执行回调。
 * @returns 收敛后的工具执行结果。
 */
export async function runToolSafely(
  requiredParams: readonly string[] | undefined,
  toolCall: ToolCall,
  runner: () => Promise<string> | string,
): Promise<ToolOutcome> {
  for (const paramName of requiredParams ?? []) {
    //G 缺失必填参数时直接收敛为错误结果，避免进入工具本体抛出未校验异常。
    if (toolCall.arguments[paramName] === undefined) {
      return { text: `参数校验失败：缺少必填字段 ${paramName}`, isError: true };
    }
  }
  try {
    const outputText = await runner();
    return { text: outputText, isError: false };
  } catch (error: unknown) {
    //G 工具本体抛出的异常统一收敛为 isError，防止单个工具故障拖垮会话主循环。
    return { text: `出错：${recordUtils.getErrorMessage(error)}`, isError: true };
  }
}
