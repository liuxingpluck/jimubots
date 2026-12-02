/**
 * 会话/工具公共类型、缓存 LRU 淘汰、按 sessionId 串行锁及 CLI 关停等待辅助工具。
 */

/** 默认内存中保留的最近会话上限（LRU 淘汰非 running 会话，防止长跑泄漏）。 */
export const DEFAULT_MAX_CACHED_SESSIONS = 200;

/** 会话生命周期运行状态（空闲 / 运行中 / 已完成 / 主动或关口停止 / 异常失败）。 */
export type SessionState = 'idle' | 'running' | 'done' | 'stopped' | 'failed';

/** 暴露给模型声明的工具元数据摘要与入参结构。 */
export interface ToolSummary {
  readonly name: string;                            /** 工具唯一名称 */
  readonly description: string;                     /** 工具功能说明（透传给模型） */
  readonly parameters?: Record<string, unknown>;    /** 工具入参 JSON Schema */
  readonly requiredParams?: readonly string[];      /** 必填参数名列表 */
}

/** 模型单步请求执行的一次工具调用载荷。 */
export interface ToolCall {
  readonly id: string;                            /** 模型生成的工具调用 ID */
  readonly name: string;                          /** 目标工具名称 */
  readonly arguments: Record<string, unknown>;    /** 结构化工具入参对象 */
}

/** 单个工具执行后的统一产出结构（错误收敛为 isError，不直接抛出拖垮主循环）。 */
export interface ToolOutcome {
  text: string;        /** 工具执行输出或错误描述文本 */
  isError: boolean;    /** 工具执行是否失败 */
}

/** 会话内存与持久化共享的单条结构化消息记录。 */
export interface SessionMessage {
  readonly role: 'user' | 'assistant' | 'toolResult';    /** 消息发送角色 */
  readonly text: string;                                 /** 消息正文或工具输出文本 */
  readonly toolCalls?: readonly ToolCall[];              /** 助手消息发起的工具调用列表 */
  readonly toolCallId?: string;                          /** 工具结果关联的工具调用 ID */
  readonly isError?: boolean;                            /** 工具结果是否表示执行报错 */
  readonly timestamp: number;                            /** 消息写入毫秒时间戳 */
}

/** 单步模型推理产出的文本回复与待执行工具调用清单。 */
export interface ModelAnswer {
  text: string;             /** 模型本步产出的自然语言回复 */
  toolCalls: ToolCall[];    /** 模型请求继续执行的工具调用列表 */
}

/**
 * 供各插件自由扩展会话元数据的键值容器（默认任意可 JSON 序列化键值，随会话一并落库）。
 * 插件可通过 TypeScript `declare module` 声明强类型字段，例如：
 * `declare module '../../Sessions.ts' { interface SessionMeta { myPluginFlag?: boolean; } }`
 */
export interface SessionMeta {
  [key: string]: unknown;  /** 任意插件自定义扩展键值对（随会话持久化落库） */
}

/** 单场会话的持久化核心状态行快照。 */
export interface SessionRow {
  readonly id: string;      /** 会话唯一 ID */
  readonly kind: string;    /** 会话类型（如 front / work） */
  model: string;            /** 当前绑定的模型标识 */
  state: SessionState;      /** 当前会话运行状态 */
  steps: number;            /** 已累计执行的模型推理步数 */
  reply: string;            /** 最近一轮最终回复或终止原因 */
  meta: SessionMeta;        /** 供各插件自由扩展的键值数据（随会话一并落库，可用 declare module 扩展） */
}

/** 创建新会话或从数据库种子恢复历史会话的可选参数。 */
export interface CreateSessionOptions {
  readonly id?: string;                         /** 指定会话 ID（省略则随机生成） */
  readonly kind?: string;                       /** 会话类型（默认 front） */
  readonly model?: string;                      /** 覆盖使用的模型标识 */
  readonly meta?: Record<string, unknown>;      /** 初始插件扩展元数据（浅拷贝后存入 session.row.meta） */
  readonly seed?: {
    readonly state?: SessionState;                    /** 从持久化记录恢复的初始状态 */
    readonly steps?: number;                          /** 已完成的累计步数 */
    readonly reply?: string;                          /** 历史最终回复文本 */
    readonly messages?: readonly SessionMessage[];    /** 历史消息轨迹切片 */
    readonly meta?: Record<string, unknown>;          /** 从数据库恢复的插件扩展元数据快照 */
  };  /** 从数据库恢复会话状态的种子数据 */
}

/**
 * 从未知异常中提取可读错误摘要。
 * @param error 捕获的异常值。
 * @returns 错误摘要文本。
 */
export function getErrorSummary(error: unknown): string {
  if (error instanceof Error) return error.message;

  return String(error);
}

/**
 * 依据 CreateSessionOptions 构建初始 SessionRow（恢复 running 状态自动降级为 idle，meta 浅拷贝防外部篡改）。
 * @param id 会话 ID。
 * @param options 创建与恢复选项。
 * @returns 初始 SessionRow。
 */
export function buildInitialSessionRow(id: string, options?: CreateSessionOptions): SessionRow {
  //G 进程重启恢复时，历史残留的 running 状态已无存活执行循环，统一降级为 idle。
  let initialState: SessionState = options?.seed?.state ?? 'idle';
  if (initialState === 'running') {
    initialState = 'idle';
  }

  //M 优先使用持久化恢复种子里的 meta，否则取创建入参里的初始 meta，并浅拷贝隔离外部引用。
  const rawMeta = options?.seed?.meta ?? options?.meta;
  const initialMeta: SessionMeta = {};
  if (rawMeta !== undefined) {
    for (const [key, val] of Object.entries(rawMeta)) {
      //G 拦截原型链保留键名，防止序列化种子注入原型污染。
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      initialMeta[key] = val;
    }
  }

  return {
    id,                                      /** 会话唯一 ID */
    kind: options?.kind ?? 'front',          /** 会话类型（默认前台对话 front） */
    model: options?.model ?? 'mock/echo',    /** 绑定模型标识（默认离线回声） */
    state: initialState,                     /** 归一化后的初始运行状态 */
    steps: options?.seed?.steps ?? 0,        /** 累计执行步数 */
    reply: options?.seed?.reply ?? '',       /** 最近一次回复或停止原因 */
    meta: initialMeta,                       /** 浅拷贝隔离后的插件扩展元数据 */
  };
}

/**
 * 刷新 Map 条目的访问顺序（删除后重插至末尾作为最新最近使用项）。
 * @param map 目标 Map。
 * @param key 键。
 * @param value 值。
 */
export function touchLruEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  //M 利用 ES Map 插入有序性，删旧重插即可 O(1) 移到 LRU 队尾。
  map.delete(key);
  map.set(key, value);
}

/**
 * 按 LRU 顺序淘汰超出容量上限的已结束会话（严禁淘汰仍在 running 的会话）。
 * @param records 会话 Map（按最近使用顺序排列）。
 * @param maxCached 最大允许缓存数。
 */
export function evictOldestIdleSessions<T extends { readonly row: { readonly state: string } }>(
  records: Map<string, T>,
  maxCached: number,
): void {
  if (records.size <= maxCached) return;

  //G 从最久未访问条目起顺序淘汰，遇到正在 running 的活跃会话跳过保留。
  for (const [id, session] of records.entries()) {
    if (records.size <= maxCached) {
      break;
    }
    if (session.row.state === 'running') {
      continue;
    }
    records.delete(id);
  }
}

/**
 * 校验工具必填参数并安全执行工具回调，异常收敛为 isError Outcome。
 * @param requiredParams 必填参数名列表。
 * @param call 工具调用载荷。
 * @param runner 执行函数。
 * @returns 工具执行结果。
 */
export async function runToolSafely(
  requiredParams: readonly string[] | undefined,
  call: ToolCall,
  runner: () => Promise<string> | string,
): Promise<ToolOutcome> {
  //G 先检查必填参数是否齐备，缺参时返回可读错误提示供模型纠正重试。
  for (const key of requiredParams ?? []) {
    if (call.arguments[key] === undefined) return { text: `参数校验失败：缺少必填字段 ${key}`, isError: true };
  }

  //M 兜底捕获同步/异步执行异常并收敛为 isError，防止单个工具崩溃拖垮会话循环。
  try {
    const text = await runner();
    return { text, isError: false };
  } catch (error: unknown) {
    return { text: `出错：${getErrorSummary(error)}`, isError: true };
  }
}

/**
 * 按字符串键串行化异步任务的轻量队列锁（同 key 互斥排队，异 key 并行，完成后自动释放条目）。
 */
export class SerialKeyQueue {
  private readonly tails = new Map<string, Promise<void>>();  /** 锁键名 → 队列尾 Promise 的映射 */

  /**
   * 排队获取指定 key 的独占执行权并执行异步任务。
   * @param key 锁键名（如 sessionId）。
   * @param task 待串行执行的异步任务。
   * @returns 任务返回值。
   */
  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    //M 将当前门闩串联到该 key 现有队尾 Promise 之后，形成同键 FIFO 串行链。
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => gate);
    this.tails.set(key, nextTail);

    await prev;
    try {
      return await task();
    } finally {
      //M 无论成败立即放行下一个排队任务；若自己已是队尾则清理 Map 键防内存泄漏。
      release();
      if (this.tails.get(key) === nextTail) {
        this.tails.delete(key);
      }
    }
  }
}

/**
 * 等待进程退出信号（SIGINT / SIGTERM）或可选外部 AbortSignal，并执行优雅关停回调。
 * @param onShutdown 关停回调。
 * @param signal 可选外部中止信号（单测可控退出用）。
 */
export async function waitForShutdown(onShutdown: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  //G 外部中止信号已预先触发时，立即执行关停回调并直接返回。
  if (signal?.aborted === true) {
    await onShutdown();
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    //M 幂等停机句柄：确保重复信号只触发一次 onShutdown，并彻底摘除事件监听。
    const handleStop = (): void => {
      if (settled) return;

      settled = true;
      process.off('SIGINT', handleStop);
      process.off('SIGTERM', handleStop);
      signal?.removeEventListener('abort', handleStop);
      void onShutdown().finally(resolve);
    };
    process.once('SIGINT', handleStop);
    process.once('SIGTERM', handleStop);
    signal?.addEventListener('abort', handleStop, { once: true });
  });
}
