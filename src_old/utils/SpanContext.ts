/**
 * JimuBots #266 异步因果跨度上下文（src/utils/SpanContext.ts）：
 * 1. 基于 Node/Bun 原生 `AsyncLocalStorage` 传递跨 `await` / `Promise.all` / `setTimeout` / Cordis 事件的父子因果关系；
 * 2. 未注册接收器或处于 `suppressed` 抑制态时零包装直通，绝不产生热路径开销或自激递归；
 * 3. 同时声明 Cordis `stackdoc/collect` 串行事件扩展类型，实现 `playground` ⇄ `trace` 零跨插件导入通信。
 */
import * as asyncHooks from 'node:async_hooks';
import type { RuntimeSpanStatus, StackDocCollectRequest } from '../types/StackDoc.ts';

declare module 'cordis' {
  interface Events {
    'stackdoc/collect'(request: StackDocCollectRequest): void | Promise<void>;    /** 调用栈跨度采集事件桥 */
  }
}

/** 活动异步跨度帧。 */
export interface SpanFrame {
  readonly spanId: string;         /** 本跨度帧进程内唯一 ID */
  parentSpanId: string;            /** 父跨度帧 ID；根节点为空串 */
  readonly suppressed: boolean;    /** 为 true 时抑制子调用自我追踪，防递归 */
}

/** 跨度开始回调单对象入参（遵循 `#783`）。 */
export interface SpanStartInput {
  readonly frame: SpanFrame;       /** 当前新建的跨度帧 */
  readonly anchorKey: string;      /** 静态锚点键名 */
  readonly sessionId: string;      /** 关联会话 ID；无会话为空串 */
  readonly startedAtMs: number;    /** 进入时刻（相对 timeOrigin 毫秒） */
  readonly params: unknown;        /** 原始入参引用（仅在接收器内同步脱敏，禁止外泄） */
}

/** 跨度结束回调单对象入参（遵循 `#783`）。 */
export interface SpanEndInput {
  readonly frame: SpanFrame;             /** 对应开始时的跨度帧 */
  readonly anchorKey: string;            /** 静态锚点键名 */
  readonly sessionId: string;            /** 关联会话 ID；无会话为空串 */
  readonly status: RuntimeSpanStatus;    /** 结束状态（ok / error / aborted 等） */
  readonly durationMs: number;           /** 执行耗时（毫秒） */
  readonly params: unknown;              /** 离开时参数引用（同步脱敏后计算差异） */
}

/** 跨度接收器：由 `trace` 插件注册，负责同步脱敏并写入环形缓冲。 */
export interface SpanSink {
  readonly onStart: (input: SpanStartInput) => void;    /** 跨度开始回调（永不抛错） */
  readonly onEnd: (input: SpanEndInput) => void;        /** 跨度结束回调（永不抛错） */
}

/** `traceFn` 单对象入参（遵循 `#783`）。 */
export interface TraceFnInput<T> {
  readonly anchorKey: string;          /** 字面量静态锚点键名（--check 会校验存在性） */
  readonly sessionId: string;          /** 关联会话 ID；无会话为空串 */
  readonly params: unknown;            /** 原始入参对象（仅在启用 sink 时进入脱敏管道） */
  readonly run: () => Promise<T>;      /** 被追踪的异步业务函数 */
}

/** 进程级异步局部存储实例。 */
const spanStorage = new asyncHooks.AsyncLocalStorage<SpanFrame>();

/** 当前激活的跨度接收器（未启用时为 null，零开销直通）。 */
let activeSink: SpanSink | null = null;

/** 进程内单调递增跨度计数器。 */
let spanOrdinal = 0;

/**
 * 注册或注销全局跨度接收器（仅由 `trace` 插件在装配/卸载时调用）。
 * @param sink 跨度接收器；传 null 表示关闭采集。
 */
export function setSpanSink(sink: SpanSink | null): void {
  activeSink = sink;
}

/**
 * 查询当前是否已注册跨度接收器。
 * @returns 已注册返回 true。
 */
export function hasActiveSpanSink(): boolean {
  return activeSink !== null;
}

/**
 * 读取当前异步上下文中的活动跨度帧。
 * @returns 当前帧；不在任何跨度内返回 undefined。
 */
export function getActiveSpan(): SpanFrame | undefined {
  return spanStorage.getStore();
}

/**
 * 在抑制态帧中同步执行回调（供 `trace` 接收器内部调用，彻底阻断自我追踪递归）。
 * @param fn 待执行的同步逻辑。
 * @returns 回调返回值。
 */
export function runSuppressed<T>(fn: () => T): T {
  const parent = spanStorage.getStore();
  const suppressedFrame: SpanFrame = {
    spanId: parent?.spanId ?? '',
    parentSpanId: parent?.parentSpanId ?? '',
    suppressed: true,
  };
  return spanStorage.run(suppressedFrame, fn);
}

/**
 * 生成下一个单调跨度帧，并自动继承当前异步父帧 ID。
 * @param parent 当前活动父帧。
 * @returns 新跨度帧。
 */
function getNextFrame(parent: SpanFrame | undefined): SpanFrame {
  spanOrdinal += 1;
  const frame: SpanFrame = {
    spanId: `s${String(spanOrdinal)}`,
    parentSpanId: '',
    suppressed: false,
  };
  if (parent !== undefined && parent.spanId.length > 0) {
    frame.parentSpanId = parent.spanId;
  }
  return frame;
}

/**
 * 安全调用接收器回调（吞掉一切异常并置于抑制态，保证绝不影响主业务）。
 * @param fn 接收器回调逻辑。
 */
function invokeSinkSafely(fn: () => void): void {
  try {
    runSuppressed(fn);
  } catch {
    //G 严守旁听铁律：跨度采集异常绝不向业务代码抛出。
  }
}

/**
 * 在独立因果跨度中执行异步业务函数；未注册接收器或处于抑制态时零包装直接透传。
 * @param input 追踪锚点、会话 ID、入参引用与执行体。
 * @returns 业务函数原始返回值。
 */
export async function traceFn<T>(input: TraceFnInput<T>): Promise<T> {
  const sink = activeSink;
  if (sink === null) return input.run();

  const parent = spanStorage.getStore();
  if (parent !== undefined && parent.suppressed) return input.run();

  const frame = getNextFrame(parent);
  const startedAtMs = performance.now();
  invokeSinkSafely(() => {
    sink.onStart({
      frame,
      anchorKey: input.anchorKey,
      sessionId: input.sessionId,
      startedAtMs,
      params: input.params,
    });
  });

  try {
    const result = await spanStorage.run(frame, input.run);
    const durationMs = performance.now() - startedAtMs;
    invokeSinkSafely(() => {
      sink.onEnd({
        frame,
        anchorKey: input.anchorKey,
        sessionId: input.sessionId,
        status: 'ok',
        durationMs,
        params: input.params,
      });
    });
    return result;
  } catch (error: unknown) {
    const durationMs = performance.now() - startedAtMs;
    invokeSinkSafely(() => {
      sink.onEnd({
        frame,
        anchorKey: input.anchorKey,
        sessionId: input.sessionId,
        status: 'error',
        durationMs,
        params: input.params,
      });
    });
    throw error;
  }
}
