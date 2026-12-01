/**
 * JimuBots #266 运行时调用栈跨度采集器（src/plugins/trace/StackSpans.ts）：
 * 1. 在 `ready` 时向四关口（before-model / after-model / before-tool / after-tool）注册前后夹击监听器，
 *    准确捕获各关口真实耗时（ms）与 SEC-02 脱敏前后参数投影；
 * 2. 绑定 `SpanContext.setSpanSink` 捕获显式 `traceFn()` 的异步因果跨度，全程运行于 `runSuppressed` 抑制态防递归；
 * 3. 采用严格有界环形缓冲（全局 4096 跨度、每会话 512 跨度、最多 32 会话 LRU），通过 `stackdoc/collect` 事件桥零耦合响应 `playground`。
 */
import * as crypto from 'node:crypto';
import type * as cordis from 'cordis';
import type { AnsweredRequest, ChatRequest, Session, SessionMessage } from '../../Sessions.ts';
import type { ToolDone, ToolGate } from '../../Tools.ts';
import type {
  RedactedJson,
  RuntimeSpanEvidence,
  RuntimeSpanStatus,
  StackDocCollectRequest,
  StackDocNodeParams,
  StackDocSessionSummary,
} from '../../types/StackDoc.ts';
import * as checks from '../../utils/Checks.ts';
import * as paramDiff from '../../utils/ParamDiff.ts';
import * as spanContext from '../../utils/SpanContext.ts';
import * as archSnapshot from './ArchSnapshot.ts';

/** 全局环形缓冲跨度硬上限。 */
export const MAX_GLOBAL_SPANS = 4096;

/** 单会话环形缓冲跨度硬上限。 */
export const MAX_SPANS_PER_SESSION = 512;

/** 内存中最多保留的会话数（LRU 淘汰）。 */
export const MAX_TRACKED_SESSIONS = 32;

/** 内部单条完整跨度存储记录。 */
interface StoredSpanRecord {
  readonly evidence: RuntimeSpanEvidence;        /** 结构化运行时跨度证据 */
  readonly paramsBefore: RedactedJson;           /** 进入前脱敏投影快照 */
  readonly paramsAfter: RedactedJson;            /** 离开后脱敏投影快照 */
}

/** 内部进行中的关口夹击上下文。 */
interface OpenGateBracket {
  readonly spanId: string;                       /** 跨度唯一 ID */
  readonly parentSpanId: string;                 /** 父跨度 ID */
  readonly anchorKey: string;                    /** 锚点键（如 gate:session/before-model） */
  readonly seq: number;                          /** 单调序号 */
  readonly startedAtMs: number;                  /** 进入时刻（ms） */
  readonly sessionId: string;                    /** 会话 ID */
  readonly stepIndex: number;                    /** 步序号 */
  readonly toolIndex: number;                    /** 工具调用序号 */
  readonly paramsBefore: RedactedJson;           /** 进入前脱敏投影 */
}

/** 内部进行中的 `traceFn` 跨度上下文。 */
interface OpenAlsSpan {
  readonly spanId: string;                       /** 跨度 ID */
  readonly parentSpanId: string;                 /** 父跨度 ID */
  readonly anchorKey: string;                    /** 锚点键 */
  readonly seq: number;                          /** 单调序号 */
  readonly startedAtMs: number;                  /** 进入时刻 */
  readonly sessionId: string;                    /** 会话 ID */
  readonly stepIndex: number;                    /** 关联步序号 */
  readonly paramsBefore: RedactedJson;           /** 进入前脱敏快照 */
}

/** 单个会话的运行态计数器与步数游标。 */
interface SessionCursorState {
  stepIndex: number;                             /** 当前已开始的 runOneStep 序号（从 0 开始） */
  toolIndex: number;                             /** 当前步内工具调用序号（从 0 开始） */
  lastActiveMs: number;                          /** 最近活跃时间戳 */
  maxStepObserved: number;                       /** 观测到的最大步序号 */
}

/**
 * 计算文本列表的短 SHA-256 摘要（仅输出前 12 位十六进制，不暴露原文）。
 * @param items 文本列表。
 * @returns 12 位摘要串；空列表返回空串。
 */
function digestTextList(items: readonly string[]): string {
  if (items.length === 0) return '';

  return crypto.createHash('sha256').update(items.join('\n---\n'), 'utf8').digest('hex').slice(0, 12);
}

/**
 * 为 `ChatRequest` / `AnsweredRequest` 构造零原文泄漏的 SEC-02 投影快照。
 * @param rawReq 模型关口请求对象。
 * @returns 脱敏投影纯 JSON 值。
 */
function projectChatRequest(rawReq: ChatRequest | AnsweredRequest): RedactedJson {
  const reqRecord = rawReq as unknown as Record<string, unknown>;
  let messages: ChatRequest['messages'] = [];
  if (Array.isArray(rawReq.messages)) {
    messages = rawReq.messages;
  }
  const lastRoles = messages.slice(-4).map((msg) => msg.role);
  let tools: ChatRequest['tools'] = [];
  if (Array.isArray(rawReq.tools)) {
    tools = rawReq.tools;
  }
  const toolNames = tools.map((tool) => tool.name);
  let systemArr: string[] = [];
  if (Array.isArray(rawReq.system)) {
    systemArr = rawReq.system;
  }

  let answerSummary: Record<string, unknown> = {
    present: false,
    textLength: 0,
    toolCallNames: [],
  };
  if (checks.isRecord(reqRecord.answer)) {
    const ans = reqRecord.answer;
    let textLength = 0;
    if (typeof ans.text === 'string') {
      textLength = ans.text.length;
    }
    let toolCallNames: string[] = [];
    if (Array.isArray(ans.toolCalls)) {
      toolCallNames = ans.toolCalls
        .filter((item): item is Record<string, unknown> => checks.isRecord(item) && typeof item.name === 'string')
        .map((item) => String(item.name));
    }
    answerSummary = {
      present: true,
      textLength,
      toolCallNames,
    };
  }

  let stopReason: string | null = null;
  if (typeof rawReq.stop === 'string') {
    stopReason = rawReq.stop;
  }

  return paramDiff.redactParamSnapshot({
    model: rawReq.model,
    systemCount: systemArr.length,
    systemDigest: digestTextList(systemArr),
    toolCount: tools.length,
    toolNames,
    messageCount: messages.length,
    lastRoles,
    answer: answerSummary,
    stop: stopReason,
  }).value;
}

/**
 * 为 `ToolGate` 构造安全脱敏参数投影。
 * @param gate 工具执行前关口载荷。
 * @returns 脱敏投影纯 JSON 值。
 */
function projectToolGate(gate: ToolGate): RedactedJson {
  let denyReason: string | null = null;
  if (typeof gate.deny === 'string') {
    denyReason = gate.deny;
  }
  let stopReason: string | null = null;
  if (typeof gate.stop === 'string') {
    stopReason = gate.stop;
  }
  return paramDiff.redactParamSnapshot({
    toolName: gate.call.name,
    callId: gate.call.id,
    args: gate.call.arguments,
    approved: denyReason === null && stopReason === null,
    deny: denyReason,
    stop: stopReason,
  }).value;
}

/**
 * 为 `ToolDone` 构造安全脱敏参数投影（不复制大段工具输出正文，仅记录长度与错误态）。
 * @param done 工具执行后关口载荷。
 * @returns 脱敏投影纯 JSON 值。
 */
function projectToolDone(done: ToolDone): RedactedJson {
  let stopReason: string | null = null;
  if (typeof done.stop === 'string') {
    stopReason = done.stop;
  }
  return paramDiff.redactParamSnapshot({
    toolName: done.call.name,
    callId: done.call.id,
    args: done.call.arguments,
    outcomeIsError: done.outcome.isError,
    outcomeLength: done.outcome.text.length,
    stop: stopReason,
  }).value;
}

/**
 * 运行时调用栈跨度采集器（由 `TraceService` 持有，全量异常吞咽、零阻塞业务）。
 */
export class StackSpanCollector {
  private readonly ctx: cordis.Context;                                     /** Cordis 上下文句柄 */
  private readonly bootSpans: StoredSpanRecord[] = [];                      /** boot 链跨度列表 */
  private readonly sessionSpans = new Map<string, StoredSpanRecord[]>();    /** sessionId -> LRU 跨度队列 */
  private readonly sessionCursors = new Map<string, SessionCursorState>();  /** sessionId -> 步/工具游标 */
  private readonly openGates = new Map<string, OpenGateBracket>();          /** `${sessionId}:${eventName}` -> 夹击中关口 */
  private readonly openAlsSpans = new Map<string, OpenAlsSpan>();           /** spanId -> 活动 traceFn 跨度 */
  private readonly activeGateBySession = new Map<string, string>();         /** sessionId -> 最近打开的关口 spanId */
  private globalSpanCount = 0;                                              /** 当前缓存跨度总数 */
  private localSpanCounter = 0;                                             /** 进程内夹击跨度序号 */
  private nextSpanSeq = 1;                                                  /** 独立于 trace_events 的单调跨度序号 */
  private bracketsRegistered = false;                                       /** 是否已在 ready 后挂载四关口夹击 */
  private disposed = false;                                                 /** 是否已卸载 */
  private bootArgv: string[] = [];                                          /** 脱敏后的启动 CLI argv */
  private readyRecordedAtMs = -1;                                           /** ready 事件触发时刻 */
  private httpRegisterStartedAtMs = -1;                                     /** http/register 捕获起始时刻 */

  /**
   * 构造跨度采集器，挂载 `stackdoc/collect` 事件桥与 `SpanContext` 接收器。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    this.ctx = ctx;
    this.bootArgv = archSnapshot.redactCliArgv(process.argv.slice(2));
    this.attachCoreHooks();
  }

  /**
   * 分配独立于 `trace_events` 的单调递增跨度序号（避免干扰既有 DB 轨迹 seq 连续性）。
   * @returns 严格递增的正整数序号。
   */
  private allocateSeq(): number {
    const seq = this.nextSpanSeq;
    this.nextSpanSeq += 1;
    return seq;
  }

  /**
   * 挂接 `http/register`、`ready`、`stackdoc/collect` 及 `SpanContext` 接收器。
   */
  private attachCoreHooks(): void {
    //M 1. 在 http/register 阶段记录部分启动跨度（trace 之前已注册的监听器无法前置观测）。
    this.ctx.on(
      'http/register',
      () => {
        if (this.disposed) return;

        this.httpRegisterStartedAtMs = performance.now();
      },
      { prepend: true },
    );
    this.ctx.on('http/register', () => {
      if (this.disposed) return;

      let durationMs: number | null = null;
      if (this.httpRegisterStartedAtMs >= 0) {
        durationMs = Math.max(0, performance.now() - this.httpRegisterStartedAtMs);
      }
      this.pushBootSpan({
        evidence: {
          spanId: this.nextSpanId('gate'),
          parentSpanId: '',
          anchorKey: 'gate:http/register',
          source: 'gate_bracket',
          seq: this.allocateSeq(),
          startedAtMs: Math.max(0, this.httpRegisterStartedAtMs),
          durationMs,
          status: 'ok',
          sessionId: '',
          stepIndex: -1,
          blobHash: '',
          changedKeys: [],
        },
        paramsBefore: paramDiff.redactParamSnapshot({ partialObservation: true }).value,
        paramsAfter: paramDiff.redactParamSnapshot({
          partialObservation: true,
          pluginCount: this.ctx.resources.pluginStatus.length,
        }).value,
      });
    });

    //M 2. 在 ready 时挂载四关口夹击监听器（此时全部插件已完成挂载，确保后置监听器处于队尾）。
    this.ctx.on('ready', (argv: string[]) => {
      if (this.disposed) return;

      this.onReady(argv);
    });

    //M 3. 响应 playground 发起的 `stackdoc/collect` 串行事件桥（零跨插件导入）。
    this.ctx.on('stackdoc/collect', (request: StackDocCollectRequest) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        this.handleCollectRequest(request);
      });
    });

    //M 4. 注册 `SpanContext` 异步跨度接收器并在卸载时清理。
    spanContext.setSpanSink({
      onStart: (startInput) => {
        if (this.disposed) return;

        const cursor = this.getOrCreateCursor(startInput.sessionId);
        let parentSpanId = startInput.frame.parentSpanId;
        if (parentSpanId.length === 0 && startInput.sessionId.length > 0) {
          parentSpanId = this.activeGateBySession.get(startInput.sessionId) ?? '';
        }
        this.openAlsSpans.set(startInput.frame.spanId, {
          spanId: startInput.frame.spanId,
          parentSpanId,
          anchorKey: startInput.anchorKey,
          seq: this.allocateSeq(),
          startedAtMs: startInput.startedAtMs,
          sessionId: startInput.sessionId,
          stepIndex: cursor?.stepIndex ?? -1,
          paramsBefore: paramDiff.redactParamSnapshot(startInput.params).value,
        });
      },
      onEnd: (endInput) => {
        if (this.disposed) return;

        const open = this.openAlsSpans.get(endInput.frame.spanId);
        if (open === undefined) return;

        this.openAlsSpans.delete(endInput.frame.spanId);
        const paramsAfter = paramDiff.redactParamSnapshot(endInput.params).value;
        let resolvedSessionId = open.sessionId.trim();
        if (
          resolvedSessionId.length === 0
          && checks.isRecord(paramsAfter)
          && typeof paramsAfter.sessionId === 'string'
        ) {
          resolvedSessionId = paramsAfter.sessionId.trim();
        }
        if (resolvedSessionId.length > 0) {
          const activeCursor = this.getOrCreateCursor(resolvedSessionId);
          if (activeCursor !== undefined) {
            activeCursor.lastActiveMs = Date.now();
          }
        }
        const diffRes = paramDiff.computeParamDiff({
          before: open.paramsBefore,
          after: paramsAfter,
          alreadyRedacted: true,
        });
        const record: StoredSpanRecord = {
          evidence: {
            spanId: open.spanId,
            parentSpanId: open.parentSpanId,
            anchorKey: open.anchorKey,
            source: 'als_span',
            seq: open.seq,
            startedAtMs: open.startedAtMs,
            durationMs: Math.max(0, endInput.durationMs),
            status: endInput.status,
            sessionId: resolvedSessionId,
            stepIndex: open.stepIndex,
            blobHash: '',
            changedKeys: diffRes.entries.map((entry) => entry.path),
          },
          paramsBefore: diffRes.before,
          paramsAfter: diffRes.after,
        };
        if (resolvedSessionId.length === 0) {
          if (!open.anchorKey.startsWith('turn/')) {
            this.pushBootSpan(record);
          }
          return;
        }
        this.pushSessionSpan(resolvedSessionId, record);
      },
    });

    this.ctx.effect(() => {
      return () => {
        this.disposed = true;
        spanContext.setSpanSink(null);
      };
    });
  }

  /**
   * 处理 `ready` 事件：记录脱敏 CLI 参数、挂载状态，并幂等挂接四关口夹击监听器。
   * @param argv `ready` 广播的命令行参数切片。
   */
  onReady(argv: readonly string[]): void {
    if (argv.length > 0) {
      this.bootArgv = archSnapshot.redactCliArgv(argv);
    }
    this.readyRecordedAtMs = performance.now();
    this.pushBootSpan({
      evidence: {
        spanId: this.nextSpanId('ready'),
        parentSpanId: '',
        anchorKey: 'event:ready',
        source: 'dispatch_event',
        seq: this.allocateSeq(),
        startedAtMs: this.readyRecordedAtMs,
        durationMs: 0,
        status: 'ok',
        sessionId: '',
        stepIndex: -1,
        blobHash: '',
        changedKeys: ['ready'],
      },
      paramsBefore: paramDiff.redactParamSnapshot({ phase: 'pre_ready' }).value,
      paramsAfter: paramDiff.redactParamSnapshot({
        phase: 'ready',
        argv: this.bootArgv,
        pluginCount: this.ctx.resources.pluginStatus.length,
      }).value,
    });

    if (this.bracketsRegistered) return;

    this.bracketsRegistered = true;
    this.registerTurnGateBrackets();
  }

  /**
   * 为一轮对话的四关口与状态通知注册前后夹击监听器（均处于 `ready` 之后，确保夹住全部插件）。
   */
  private registerTurnGateBrackets(): void {
    //M 追踪 session/change 推进与终态（同时收敛任何因提前返回而未闭合的 bailed 关口）。
    this.ctx.on('session/change', (session: Session, prevState: string) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        try {
          const sid = session.row.id;
          this.flushBailedGatesForSession(sid);
          const cursor = this.getOrCreateCursor(sid);
          if (cursor !== undefined) {
            if (session.row.state === 'running') {
              cursor.stepIndex = -1;
              cursor.toolIndex = -1;
            }
            cursor.lastActiveMs = Date.now();
          }
          const isRunning = session.row.state === 'running';
          let anchorKey = 'turn/event:session/change~done';
          if (isRunning) {
            anchorKey = 'turn/event:session/change~running';
          }
          this.pushSessionSpan(sid, {
            evidence: {
              spanId: this.nextSpanId('evt'),
              parentSpanId: '',
              anchorKey,
              source: 'dispatch_event',
              seq: this.allocateSeq(),
              startedAtMs: performance.now(),
              durationMs: 0,
              status: 'ok',
              sessionId: sid,
              stepIndex: -1,
              blobHash: '',
              changedKeys: ['/state'],
            },
            paramsBefore: paramDiff.redactParamSnapshot({ state: prevState, steps: session.row.steps }).value,
            paramsAfter: paramDiff.redactParamSnapshot({
              state: session.row.state,
              steps: session.row.steps,
              replyLength: session.row.reply.length,
            }).value,
          });
        } catch {
          //G 旁听异常永不向外抛出。
        }
      });
    });

    //M 追踪 session/new-message（用于标记 user/assistant/toolResult 广播事件）。
    this.ctx.on('session/new-message', (session: Session, message: SessionMessage) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        try {
          const sid = session.row.id;
          const cursor = this.getOrCreateCursor(sid);
          let anchorKey = 'turn/event:session/new-message~user';
          let stepIdx = -1;
          let toolIdx = -1;
          if (message.role === 'assistant') {
            anchorKey = 'turn/event:session/new-message~assistant';
            stepIdx = cursor?.stepIndex ?? 0;
          }
          if (message.role === 'toolResult') {
            anchorKey = 'turn/event:session/new-message~toolResult';
            stepIdx = cursor?.stepIndex ?? 0;
            toolIdx = cursor?.toolIndex ?? 0;
          }
          this.pushSessionSpan(sid, {
            evidence: {
              spanId: this.nextSpanId('msg'),
              parentSpanId: '',
              anchorKey,
              source: 'dispatch_event',
              seq: this.allocateSeq(),
              startedAtMs: performance.now(),
              durationMs: 0,
              status: 'ok',
              sessionId: sid,
              stepIndex: stepIdx,
              toolIndex: toolIdx,
              blobHash: '',
              changedKeys: ['/messageCount'],
            },
            paramsBefore: paramDiff.redactParamSnapshot({
              messageCount: Math.max(0, session.messages.length - 1),
            }).value,
            paramsAfter: paramDiff.redactParamSnapshot({
              messageCount: session.messages.length,
              role: message.role,
              textLength: message.text.length,
              toolCallCount: message.toolCalls?.length ?? 0,
            }).value,
          });
        } catch {
          //G 旁听异常永不向外抛出。
        }
      });
    });

    //M 关口 1：session/before-model 前置 + 后置夹击
    this.ctx.on(
      'session/before-model',
      (req: ChatRequest) => {
        if (this.disposed) return;

        spanContext.runSuppressed(() => {
          try {
            const sid = req.session.row.id;
            this.flushBailedGatesForSession(sid);
            const cursor = this.getOrCreateCursor(sid);
            let stepIndex = 0;
            if (cursor !== undefined) {
              cursor.stepIndex += 1;
              cursor.toolIndex = -1;
              cursor.lastActiveMs = Date.now();
              if (cursor.stepIndex > cursor.maxStepObserved) {
                cursor.maxStepObserved = cursor.stepIndex;
              }
              stepIndex = cursor.stepIndex;
            }
            this.openGate(sid, 'session/before-model', stepIndex, -1, projectChatRequest(req));
          } catch {
            //G 绝不抛错。
          }
        });
      },
      { prepend: true },
    );
    this.ctx.on('session/before-model', (req: ChatRequest) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        try {
          this.closeGate(req.session.row.id, 'session/before-model', projectChatRequest(req), 'ok');
        } catch {
          //G 绝不抛错。
        }
      });
    });

    //M 关口 2：session/after-model 前置 + 后置夹击
    this.ctx.on(
      'session/after-model',
      (req: AnsweredRequest) => {
        if (this.disposed) return;

        spanContext.runSuppressed(() => {
          try {
            const sid = req.session.row.id;
            this.flushBailedGatesForSession(sid);
            const cursor = this.getOrCreateCursor(sid);
            this.openGate(sid, 'session/after-model', cursor?.stepIndex ?? 0, -1, projectChatRequest(req));
          } catch {
            //G 绝不抛错。
          }
        });
      },
      { prepend: true },
    );
    this.ctx.on('session/after-model', (req: AnsweredRequest) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        try {
          this.closeGate(req.session.row.id, 'session/after-model', projectChatRequest(req), 'ok');
        } catch {
          //G 绝不抛错。
        }
      });
    });

    //M 关口 3：session/before-tool 前置 + 后置夹击
    this.ctx.on(
      'session/before-tool',
      (gate: ToolGate) => {
        if (this.disposed) return;

        spanContext.runSuppressed(() => {
          try {
            const sid = gate.session.row.id;
            this.flushBailedGatesForSession(sid);
            const cursor = this.getOrCreateCursor(sid);
            let stepIndex = 0;
            let toolIndex = 0;
            if (cursor !== undefined) {
              if (cursor.stepIndex < 0) {
                cursor.stepIndex = 0;
              }
              cursor.toolIndex += 1;
              cursor.lastActiveMs = Date.now();
              stepIndex = cursor.stepIndex;
              toolIndex = cursor.toolIndex;
            }
            this.openGate(sid, 'session/before-tool', stepIndex, toolIndex, projectToolGate(gate));
          } catch {
            //G 绝不抛错。
          }
        });
      },
      { prepend: true },
    );
    this.ctx.on('session/before-tool', (gate: ToolGate) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        try {
          let status: RuntimeSpanStatus = 'ok';
          if (gate.deny !== undefined || gate.stop !== undefined) {
            status = 'aborted';
          }
          this.closeGate(gate.session.row.id, 'session/before-tool', projectToolGate(gate), status);
        } catch {
          //G 绝不抛错。
        }
      });
    });

    //M 关口 4：session/after-tool 前置 + 后置夹击
    this.ctx.on(
      'session/after-tool',
      (done: ToolDone) => {
        if (this.disposed) return;

        spanContext.runSuppressed(() => {
          try {
            const sid = done.session.row.id;
            this.flushBailedGatesForSession(sid);
            const cursor = this.getOrCreateCursor(sid);
            this.openGate(
              sid,
              'session/after-tool',
              cursor?.stepIndex ?? 0,
              Math.max(0, cursor?.toolIndex ?? 0),
              projectToolDone(done),
            );
          } catch {
            //G 绝不抛错。
          }
        });
      },
      { prepend: true },
    );
    this.ctx.on('session/after-tool', (done: ToolDone) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        try {
          let status: RuntimeSpanStatus = 'ok';
          if (done.stop !== undefined) {
            status = 'aborted';
          }
          this.closeGate(done.session.row.id, 'session/after-tool', projectToolDone(done), status);
        } catch {
          //G 绝不抛错。
        }
      });
    });
  }

  /**
   * 生成单调本地跨度 ID。
   * @param prefix 前缀标识。
   * @returns 唯一跨度 ID。
   */
  private nextSpanId(prefix: string): string {
    this.localSpanCounter += 1;
    return `${prefix}_${String(this.localSpanCounter)}`;
  }

  /**
   * 获取或创建会话的步/工具游标状态。
   * @param sessionId 会话 ID。
   * @returns 游标对象；空 sessionId 返回 undefined。
   */
  private getOrCreateCursor(sessionId: string): SessionCursorState | undefined {
    const clean = sessionId.trim();
    if (clean.length === 0) return undefined;

    let cursor = this.sessionCursors.get(clean);
    if (cursor === undefined) {
      cursor = {
        stepIndex: -1,
        toolIndex: -1,
        lastActiveMs: Date.now(),
        maxStepObserved: -1,
      };
      this.sessionCursors.set(clean, cursor);
      return cursor;
    }
    cursor.lastActiveMs = Date.now();
    return cursor;
  }

  /**
   * 开启一个关口夹击跨度。
   * @param sessionId 会话 ID。
   * @param eventName 关口事件名。
   * @param stepIndex 当前步序号。
   * @param toolIndex 当前工具序号。
   * @param paramsBefore 进入前脱敏投影。
   */
  private openGate(
    sessionId: string,
    eventName: string,
    stepIndex: number,
    toolIndex: number,
    paramsBefore: RedactedJson,
  ): void {
    const spanId = this.nextSpanId('gate');
    const activeParent = spanContext.getActiveSpan()?.spanId ?? '';
    const key = `${sessionId}:${eventName}`;
    this.openGates.set(key, {
      spanId,
      parentSpanId: activeParent,
      anchorKey: `gate:${eventName}`,
      seq: this.allocateSeq(),
      startedAtMs: performance.now(),
      sessionId,
      stepIndex,
      toolIndex,
      paramsBefore,
    });
    this.activeGateBySession.set(sessionId, spanId);
  }

  /**
   * 正常闭合一个关口夹击跨度并计算前后脱敏差异。
   * @param sessionId 会话 ID。
   * @param eventName 关口事件名。
   * @param paramsAfter 离开后脱敏投影。
   * @param status 结束状态。
   */
  private closeGate(
    sessionId: string,
    eventName: string,
    paramsAfter: RedactedJson,
    status: RuntimeSpanStatus,
  ): void {
    const key = `${sessionId}:${eventName}`;
    const open = this.openGates.get(key);
    if (open === undefined) return;

    this.openGates.delete(key);
    if (this.activeGateBySession.get(sessionId) === open.spanId) {
      this.activeGateBySession.delete(sessionId);
    }

    const durationMs = Math.max(0, performance.now() - open.startedAtMs);
    const diffRes = paramDiff.computeParamDiff({
      before: open.paramsBefore,
      after: paramsAfter,
      alreadyRedacted: true,
    });
    this.pushSessionSpan(sessionId, {
      evidence: {
        spanId: open.spanId,
        parentSpanId: open.parentSpanId,
        anchorKey: open.anchorKey,
        source: 'gate_bracket',
        seq: open.seq,
        startedAtMs: open.startedAtMs,
        durationMs,
        status,
        sessionId,
        stepIndex: open.stepIndex,
        toolIndex: open.toolIndex,
        blobHash: '',
        changedKeys: diffRes.entries.map((entry) => entry.path),
      },
      paramsBefore: diffRes.before,
      paramsAfter: diffRes.after,
    });
  }

  /**
   * 收敛指定会话中任何尚未闭合的关口跨度并标记为 `bailed`（当某监听器返回非 undefined 导致 serial 提前终止时触发）。
   * @param sessionId 会话 ID。
   */
  private flushBailedGatesForSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    const nowMs = performance.now();
    for (const [key, open] of this.openGates.entries()) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      this.openGates.delete(key);
      if (this.activeGateBySession.get(sessionId) === open.spanId) {
        this.activeGateBySession.delete(sessionId);
      }
      this.pushSessionSpan(sessionId, {
        evidence: {
          spanId: open.spanId,
          parentSpanId: open.parentSpanId,
          anchorKey: open.anchorKey,
          source: 'gate_bracket',
          seq: open.seq,
          startedAtMs: open.startedAtMs,
          durationMs: Math.max(0, nowMs - open.startedAtMs),
          status: 'bailed',
          sessionId,
          stepIndex: open.stepIndex,
          toolIndex: open.toolIndex,
          blobHash: '',
          changedKeys: [],
        },
        paramsBefore: open.paramsBefore,
        paramsAfter: open.paramsBefore,
      });
    }
  }

  /**
   * 写入一条启动链跨度（维持全局环形缓冲硬上限）。
   * @param record 跨度存储记录。
   */
  private pushBootSpan(record: StoredSpanRecord): void {
    if (this.bootSpans.length >= MAX_SPANS_PER_SESSION) {
      this.bootSpans.shift();
      this.globalSpanCount = Math.max(0, this.globalSpanCount - 1);
    }
    this.bootSpans.push(record);
    this.globalSpanCount += 1;
    this.enforceGlobalLimit();
  }

  /**
   * 写入一条会话跨度，执行单会话 512 限制、32 会话 LRU 淘汰与 4096 全局硬上限。
   * @param sessionId 会话 ID。
   * @param record 跨度存储记录。
   */
  private pushSessionSpan(sessionId: string, record: StoredSpanRecord): void {
    const cleanId = sessionId.trim();
    if (cleanId.length === 0) return;

    let list = this.sessionSpans.get(cleanId);
    if (list !== undefined) {
      this.sessionSpans.delete(cleanId);
      this.sessionSpans.set(cleanId, list);
    }
    if (list === undefined) {
      list = [];
      this.sessionSpans.set(cleanId, list);
    }

    if (list.length >= MAX_SPANS_PER_SESSION) {
      list.shift();
      this.globalSpanCount = Math.max(0, this.globalSpanCount - 1);
    }
    list.push(record);
    this.globalSpanCount += 1;

    while (this.sessionSpans.size > MAX_TRACKED_SESSIONS) {
      const oldestKey = this.sessionSpans.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const dropped = this.sessionSpans.get(oldestKey);
      this.sessionSpans.delete(oldestKey);
      this.sessionCursors.delete(oldestKey);
      this.globalSpanCount = Math.max(0, this.globalSpanCount - (dropped?.length ?? 0));
    }

    this.enforceGlobalLimit();
  }

  /**
   * 强制执行全局 4096 跨度上限，优先淘汰最旧会话中的最早跨度。
   */
  private enforceGlobalLimit(): void {
    while (this.globalSpanCount > MAX_GLOBAL_SPANS) {
      const oldestKey = this.sessionSpans.keys().next().value;
      if (oldestKey === undefined) {
        if (this.bootSpans.length > 0) {
          this.bootSpans.shift();
          this.globalSpanCount = Math.max(0, this.globalSpanCount - 1);
          continue;
        }
        break;
      }
      const list = this.sessionSpans.get(oldestKey);
      if (list === undefined || list.length === 0) {
        this.sessionSpans.delete(oldestKey);
        continue;
      }
      list.shift();
      this.globalSpanCount = Math.max(0, this.globalSpanCount - 1);
      if (list.length === 0) {
        this.sessionSpans.delete(oldestKey);
      }
    }
  }

  /**
   * 列出当前环形缓冲中最近活跃的会话列表（按最近活跃时间倒序）。
   * @param limit 最大返回条数。
   * @returns 会话摘要数组。
   */
  listRecentSessions(limit: number): StackDocSessionSummary[] {
    const items: StackDocSessionSummary[] = [];
    for (const [sessionId, list] of this.sessionSpans.entries()) {
      const cursor = this.sessionCursors.get(sessionId);
      const stepCount = Math.max(0, (cursor?.maxStepObserved ?? -1) + 1);
      items.push({
        sessionId,
        spanCount: list.length,
        stepCount,
        lastActiveMs: cursor?.lastActiveMs ?? 0,
      });
    }
    items.sort((a, b) => b.lastActiveMs - a.lastActiveMs);
    return items.slice(0, Math.max(1, limit));
  }

  /**
   * 响应 `playground` 发起的 `stackdoc/collect` 事件桥请求，填充跨度、参数快照、插件顺序与最近会话列表。
   * @param request 可变采集请求对象。
   */
  private handleCollectRequest(request: StackDocCollectRequest): void {
    request.responded = true;
    const sessionLimit = request.sessionLimit ?? 20;
    request.recentSessions = this.listRecentSessions(sessionLimit);
    request.pluginOrder = this.ctx.resources.pluginStatus
      .filter((item) => item.state === 'ok')
      .map((item) => item.name);
    request.bootArgv = [...this.bootArgv];

    if (request.listSessionsOnly === true) return;

    const maxSpans = Math.max(1, Math.min(request.maxSpans, MAX_GLOBAL_SPANS));
    let selectedRecords: StoredSpanRecord[] = [];

    if (request.chainId === 'boot') {
      selectedRecords = this.bootSpans.slice(-maxSpans);
    }

    if (request.chainId === 'turn') {
      let targetSid = request.sessionId.trim();
      if (targetSid.length === 0 && request.recentSessions.length > 0) {
        targetSid = request.recentSessions[0].sessionId;
      }
      if (targetSid.length > 0) {
        this.flushBailedGatesForSession(targetSid);
        const list = this.sessionSpans.get(targetSid) ?? [];
        selectedRecords = list.slice(-maxSpans);
      }
    }

    const spans: RuntimeSpanEvidence[] = [];
    const nodeParams: StackDocNodeParams[] = [];
    for (const rec of selectedRecords) {
      spans.push(rec.evidence);
      nodeParams.push({
        spanId: rec.evidence.spanId,
        paramsBefore: rec.paramsBefore,
        paramsAfter: rec.paramsAfter,
      });
    }
    request.spans = spans;
    request.nodeParams = nodeParams;
  }
}
