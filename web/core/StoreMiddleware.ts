/**
 * 积木 AI Zustand 5 极简状态变更日志中间件：
 * 每次状态提交时自动提取变化字段摘要，并按 [STATE] <store>.<action> | 说明： <reason> | <变化摘要> 输出竖线日志。
 */
import type * as zustand from 'zustand';
import * as logger from './Logger.ts';

/** 当前正在执行的业务动作元信息上下文。 */
interface StateActionMeta {
  readonly action: string;    /** 状态动作名称 */
  readonly reason: string;    /** 状态变更业务说明 */
}

/** 内部维护的当前同步动作元信息（按 storeName 隔离）。 */
const activeMetaByStore = new Map<string, StateActionMeta>();

/**
 * 格式化单个状态值为简短可读摘要（长数组记长度、字符串做截断）。
 * @param value 状态属性值。
 * @returns 简洁文本摘要。
 */
function formatSummaryValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);

  if (typeof value === 'string') {
    if (value.length <= 24) return value;

    return `${value.slice(0, 21)}...`;
  }
  if (Array.isArray(value)) return `len(${String(value.length)})`;

  return '{obj}';
}

/**
 * 对比变更前后的状态快照，生成简洁变化摘要字符串。
 * @param input 变更前快照与变更后快照。
 * @returns 变化字段摘要文本。
 */
function buildStateDiffSummary<T extends object>(input: {
  readonly prevState: T;    /** 更新前状态快照 */
  readonly nextState: T;    /** 更新后状态快照 */
}): string {
  const parts: string[] = [];
  const prevRecord = input.prevState as Record<string, unknown>;
  const nextRecord = input.nextState as Record<string, unknown>;

  for (const key of Object.keys(nextRecord)) {
    const nextVal = nextRecord[key];
    if (typeof nextVal === 'function') {
      continue;
    }
    const prevVal = prevRecord[key];
    if (Object.is(prevVal, nextVal)) {
      continue;
    }
    const beforeStr = formatSummaryValue(prevVal);
    const afterStr = formatSummaryValue(nextVal);
    parts.push(`${key}:${beforeStr}->${afterStr}`);
    if (parts.length >= 4) {
      break;
    }
  }

  if (parts.length === 0) return 'no-change';

  return parts.join(', ');
}

/**
 * 在同步上下文内绑定指定 Store 的状态变更动作与说明标签。
 * @template R
 * @param input Store 名称、动作名、说明与执行回调。
 * @returns 回调返回值。
 */
export function runWithStateMeta<R>(input: {
  readonly storeName: string;    /** Store 标识名称 */
  readonly action: string;       /** 本次动作名称 */
  readonly reason: string;       /** 本次状态更新理由 */
  readonly fn: () => R;          /** 执行状态写入的回调函数 */
}): R {
  const previous = activeMetaByStore.get(input.storeName);
  activeMetaByStore.set(input.storeName, { action: input.action, reason: input.reason });
  try {
    return input.fn();
  } finally {
    if (previous === undefined) {
      activeMetaByStore.delete(input.storeName);
    }
    if (previous !== undefined) {
      activeMetaByStore.set(input.storeName, previous);
    }
  }
}

/**
 * 为 Zustand 5 状态切片注入自动竖线变更日志能力。
 * @template T
 * @param input Store 名称与原始 StateCreator 构造回调。
 * @returns 包装后的 Zustand 5 StateCreator。
 */
export function withStateLogging<T extends object>(input: {
  readonly storeName: string;                              /** Store 对外日志名称 */
  readonly creator: zustand.StateCreator<T, [], []>;       /** 原始 Zustand 状态构造器 */
}): zustand.StateCreator<T, [], []> {
  return (set, get, store) => {
    const loggedSet: typeof set = (partial, replace) => {
      const prevState = get();
      set(partial, replace as never);
      const nextState = get();
      const summary = buildStateDiffSummary({ prevState, nextState });
      if (summary === 'no-change') return;

      let meta = activeMetaByStore.get(input.storeName);
      if (meta === undefined) {
        meta = { action: 'setState', reason: '更新前端状态' };
      }
      logger.logLine({
        tag: 'STATE',
        from: input.storeName,
        target: meta.action,
        reason: meta.reason,
        detail: summary,
      });
    };

    return input.creator(loggedSet, get, store);
  };
}
