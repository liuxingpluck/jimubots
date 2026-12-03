/**
 * 积木 AI 右侧单会话完整执行轨迹日志加载辅助模块：
 * 为 ChatStore 提供简洁可观测的 `GET /api/sessions/:id/log` 加载封装，保持主 Store 精简。
 */
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import * as timelineHelper from './ChatTimelineHelper.ts';

/** 日志抽屉局部状态补丁字段集合。 */
export interface LogDrawerPatch {
  readonly logDrawerOpen?: boolean;
  readonly logTargetSessionId?: string;
  readonly logPath?: string;
  readonly logLines?: readonly string[];
  readonly loadingLog?: boolean;
  readonly logError?: string;
}

/** 当前正在请求日志的会话编号集合（防止定时轮询叠加并发请求）。 */
const inFlightLogIds = new Set<string>();

/**
 * 向服务端拉取指定 20 位会话的切片执行日志并更新抽屉状态。
 * @param input 会话编号、可选静默标记及校验/补丁回调。
 * @returns 拉取完成承诺。
 */
export async function loadSessionLogIntoDrawer(input: {
  readonly sessionId: string;
  readonly silent: boolean;
  readonly getCurrentTargetId: () => string;
  readonly getCurrentLines: () => readonly string[];
  readonly patchState: (patch: LogDrawerPatch) => void;
}): Promise<void> {
  const cleanId = input.sessionId.trim();
  if (cleanId.length === 0) return;
  if (inFlightLogIds.has(cleanId)) return;

  inFlightLogIds.add(cleanId);
  try {
    const res = await apiClient.fetchSessionLog({ sessionId: cleanId, silent: input.silent });
    if (input.getCurrentTargetId() !== cleanId) return;

    const prevLines = input.getCurrentLines();
    const sameLen = prevLines.length === res.lines.length;
    const sameTail = prevLines[prevLines.length - 1] === res.lines[res.lines.length - 1];
    if (input.silent && prevLines.length > 0 && sameLen && sameTail) return;

    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'loadSessionLog',
      reason: `载入会话 ${cleanId} 的 ${String(res.lines.length)} 行执行轨迹日志`,
      fn: () =>
        input.patchState({
          logPath: res.logPath,
          logLines: res.lines,
          loadingLog: false,
          logError: '',
        }),
    });
  } catch (err: unknown) {
    if (input.getCurrentTargetId() !== cleanId) return;

    storeMiddleware.runWithStateMeta({
      storeName: 'ChatStore',
      action: 'loadSessionLog',
      reason: `拉取会话 ${cleanId} 日志失败`,
      fn: () =>
        input.patchState({
          loadingLog: false,
          logError: timelineHelper.readErrorText({ err }),
        }),
    });
  } finally {
    inFlightLogIds.delete(cleanId);
  }
}
