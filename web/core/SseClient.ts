/**
 * 积木 AI 前端单会话 SSE 实时事件流订阅客户端：
 * 使用 fetch 流式读取器解析 text/event-stream 帧，同时兼容本机回环与远端 Bearer 令牌。
 */
import * as httpBase from './HttpBase.ts';
import * as logger from './Logger.ts';
import type * as types from './Types.ts';

/**
 * 解析单段 SSE 文本帧为事件名与强类型 JSON 载荷对象。
 * @param input 原始双换行分隔的文本块。
 * @returns 解析出的事件名与 SseSessionFrame，注释或心跳行返回 undefined。
 */
function parseSseEventBlock(input: {
  readonly rawBlock: string;
}): { readonly eventName: string; readonly payload: types.SseSessionFrame } | undefined {
  let eventName = 'message';
  const dataLines: string[] = [];
  for (const line of input.rawBlock.split(/\r?\n/u)) {
    if (line.startsWith(':') || line.trim().length === 0) {
      continue;
    }
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim());
    }
  }
  if (dataLines.length === 0) return undefined;

  try {
    const parsed = JSON.parse(dataLines.join('\n')) as types.SseSessionFrame;
    return { eventName, payload: parsed };
  } catch {
    return undefined;
  }
}

/**
 * 订阅单会话 SSE 事件流（GET ./api/sessions/:id/events）。
 * @param input 会话编号与帧/终态/错误回调。
 * @returns 主动中断 SSE 长连接的取消函数。
 */
export function subscribeSessionEvents(input: {
  readonly sessionId: string;
  readonly onSession: (frame: types.SseSessionFrame) => void;
  readonly onDone: (frame: types.SseSessionFrame) => void;
  readonly onError: (reason: string) => void;
}): () => void {
  const controller = new AbortController();
  const cleanId = encodeURIComponent(input.sessionId);
  const url = `./api/sessions/${cleanId}/events`;
  const headers = httpBase.buildRequestHeaders({ hasJsonBody: false });
  headers.set('accept', 'text/event-stream');

  logger.logLine({
    tag: 'HTTP',
    from: 'SseClient',
    target: `SSE ${url}`,
    reason: '建立单会话实时事件流订阅',
  });

  const runReader = async (): Promise<void> => {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) {
        input.onError(`SSE 建立失败（HTTP ${String(response.status)}）`);
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finished = false;

      while (!finished) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        const blocks = buffer.split('\n\n');
        const tail = blocks.pop();
        buffer = '';
        if (tail !== undefined) {
          buffer = tail;
        }

        for (const rawBlock of blocks) {
          const parsed = parseSseEventBlock({ rawBlock });
          if (parsed === undefined) {
            continue;
          }
          if (parsed.eventName === 'session') {
            input.onSession(parsed.payload);
          }
          if (parsed.eventName === 'done') {
            finished = true;
            input.onDone(parsed.payload);
            break;
          }
        }
      }
      if (!finished && !controller.signal.aborted) {
        input.onError('SSE 流在收到 done 帧前被关闭');
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) return;

      let errMsg = String(err);
      if (err instanceof Error) {
        errMsg = err.message;
      }
      input.onError(errMsg);
    }
  };

  void runReader();

  return () => {
    controller.abort();
  };
}
