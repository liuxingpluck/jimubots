/**
 * 会话骨架服务（Cordis Service: sessions）：
 * 管理会话状态机与模型/工具主循环，严格区分 ctx.serial（四关口拦门）与 ctx.emit（纯通知）。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import type { ToolCall, ToolDone, ToolSummary } from './Tools.ts';
import * as sessionHelpers from './utils/SessionHelpers.ts';

import type {
  CreateSessionOptions,
  ModelAnswer,
  SessionMessage,
  SessionMeta,
  SessionRow,
  SessionState,
} from './utils/SessionHelpers.ts';

export type { CreateSessionOptions, ModelAnswer, SessionMessage, SessionMeta, SessionRow, SessionState };

declare module 'cordis' {
  interface Context {
    sessions: Sessions;  /** 会话骨架服务实例 */
  }
  interface Events {
    'session/before-model'(request: ChatRequest): void | Promise<void>;        /** 关口一：调模型前改写或拦截 */
    'session/after-model'(request: AnsweredRequest): void | Promise<void>;     /** 关口二：模型返回后审查回答 */
    'session/after-tool'(done: ToolDone): void | Promise<void>;                /** 关口四：工具执行后审查或修改结果 */
    'session/new-message'(session: Session, message: SessionMessage): void;    /** 通知：会话新增消息 */
    'session/change'(session: Session, prevState: SessionState): void;         /** 通知：会话状态变更 */
  }
}

/** 关口一（session/before-model）流转的对话请求载荷，供插件注入提示词或写入回答。 */
export interface ChatRequest {
  readonly session: Session;              /** 当前关联的会话实例 */
  readonly model: string;                 /** 目标模型标识（如 provider/model） */
  readonly system: string[];              /** 注入的系统提示词列表 */
  readonly tools: ToolSummary[];          /** 本轮可用的工具 Schema 清单 */
  readonly messages: SessionMessage[];    /** 本轮发送给模型的消息历史 */
  readonly signal: AbortSignal;           /** 本轮运行的中止控制信号 */
  stop?: string;                          /** 非空时由关口拦停整轮会话的原因 */
  answer?: ModelAnswer;                   /** 模型插件填充的结构化回复结果 */
}

/** 关口二（session/after-model）审查阶段的对话请求载荷（已保证填充 answer）。 */
export interface AnsweredRequest extends ChatRequest {
  answer: ModelAnswer;  /** 关口一已填充确认的模型回复结果 */
}

/** 单场会话防极端死循环的安全兜底上限（四个九，正常复杂长任务绝不卡步数）。 */
const MAX_LOOP_STEPS = 9999;

/** 单场会话实例：持有消息历史与推进主循环。 */
export class Session {
  readonly row: SessionRow;                                /** 当前会话状态行快照 */
  readonly messages: SessionMessage[] = [];                /** 会话内存消息历史 */
  private readonly ctx: cordis.Context;                    /** Cordis 上下文句柄 */
  private abortController: AbortController | undefined;    /** 本轮运行的中止控制器 */

  /**
   * 构造单场会话实例（由 Sessions.create 统一创建与缓存）。
   * @param ctx Cordis 上下文句柄（用于触发四关口与通知事件）。
   * @param row 初始或从持久化记录恢复的会话状态行。
   */
  constructor(ctx: cordis.Context, row: SessionRow) {
    this.ctx = ctx;
    this.row = row;
  }

  /**
   * 追加一条用户消息并广播 `session/new-message` 通知。
   * @param text 用户输入消息文本。
   */
  send(text: string): void {
    //M 追加用户消息并触发 session/new-message 通知供持久化插件落库。
    this.append({ role: 'user', text, timestamp: Date.now() });
  }

  /**
   * 外部或关口主动喊停本轮会话：中止进行中的异步请求，记录停止原因并切为 stopped。
   * @param reason 终止原因说明（写入 session.row.reply）。
   */
  stop(reason: string): void {
    //M 若存在进行中的模型或工具请求，立即广播 AbortSignal 中止信号。
    if (this.abortController !== undefined) {
      this.abortController.abort();
    }
    this.row.reply = reason;
    this.transition('stopped');
  }

  /**
   * 读取插件写入 `session.row.meta` 的自定义扩展字段（支持 `declare module` 对 `SessionMeta` 做强类型扩展）。
   * @param key 元数据键名。
   * @returns 已设置的元数据值，未设置或非法保留键返回 undefined。
   */
  getMeta<T = unknown>(key: string): T | undefined {
    //G 仅读取自身属性，避免命中 Object.prototype 原型链键名。
    if (!Object.hasOwn(this.row.meta, key)) return undefined;

    return this.row.meta[key] as T;
  }

  /**
   * 向 `session.row.meta` 写入插件自定义扩展键值对（随会话一并持久化落库，禁止原型污染保留键）。
   * @param key 元数据键名（禁止 `__proto__`/`constructor`/`prototype`）。
   * @param value 可 JSON 序列化的扩展数据。
   */
  setMeta(key: string, value: unknown): void {
    //G 拦截原型链保留键，防止恶意元数据造成原型污染。
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`非法会话元数据键名：${key}`);
    }
    this.row.meta[key] = value;
  }

  /**
   * 推进一场会话主循环直到模型不再请求工具、被关口喊停、达兜底上限或出错（异常必收敛为 failed）。
   * @returns 推进完成后的最终会话状态行快照。
   */
  async run(): Promise<SessionRow> {
    //G 幂等防重入：同一场会话已处于 running 时直接返回当前行快照。
    if (this.row.state === 'running') return this.row;

    //M 为本轮主循环创建独立中止控制器并切为 running 状态。
    this.abortController = new AbortController();
    const abortSignal = this.abortController.signal;  //M 本轮运行的中止信号
    this.transition('running');

    //==========================================================
    //M 主循环：before-model -> after-model -> before/after-tool
    //==========================================================
    try {
      for (let loopStep = 0; loopStep < MAX_LOOP_STEPS; loopStep += 1) {
        const stepOutcome = await this.runOneStep(abortSignal);
        if (stepOutcome === 'halt') return this.row;
      }

      //G 兜底防死循环保护：跑满步数上限后主动停机并标记 stopped。
      this.row.reply = '停止：达到最大循环步数上限';
      this.transition('stopped');
      return this.row;
    } catch (loopError: unknown) {
      //G 主循环任意异常统一收敛为 failed 状态，绝不向调用方泄漏未捕获崩溃。
      this.row.reply = sessionHelpers.getErrorSummary(loopError);
      this.transition('failed');
      return this.row;
    }
  }

  /**
   * 执行单步模型推理循环：依次经过关口一（before-model）与关口二（after-model），无工具调用时结束，否则分派工具。
   * @param abortSignal 本轮运行的中止控制信号。
   * @returns `'continue'` 表示继续下一步循环，`'halt'` 表示本轮会话已收敛终止。
   */
  private async runOneStep(abortSignal: AbortSignal): Promise<'continue' | 'halt'> {
    //G 步首检查状态与中止信号，防止外部 stop 后继续发起下一轮模型调用。
    if (this.row.state !== 'running' || abortSignal.aborted) return 'halt';

    this.row.steps += 1;
    //M 组装本步发送给模型插件的请求快照
    const chatRequest: ChatRequest = {
      session: this,                                       /** 当前关联的会话实例 */
      model: this.row.model,                               /** 本轮使用的模型标识 */
      system: [],                                          /** 待插件注入的系统提示词数组 */
      tools: this.ctx.tools.listForKind(this.row.kind),    /** 当前会话类型可见的工具清单 */
      messages: [...this.messages],                        /** 截至本步的历史消息拷贝 */
      signal: abortSignal,                                 /** 本轮运行的中止控制信号 */
    };

    //M 关口一（ctx.serial）：模型调用前允许插件注入提示词、模拟回答或喊停。
    await this.ctx.serial('session/before-model', chatRequest);
    if (chatRequest.stop !== undefined) {
      this.stop(chatRequest.stop);
      return 'halt';
    }
    //G 没有任何模型插件响应且未主动喊停时，收口为 failed 避免空转。
    if (chatRequest.answer === undefined) {
      this.row.reply = '失败：未挂载模型响应插件';
      this.transition('failed');
      return 'halt';
    }

    //M 关口二（ctx.serial）：模型返回后审查回答，允许改写或拦停。
    const answeredRequest: AnsweredRequest = { ...chatRequest, answer: chatRequest.answer };
    await this.ctx.serial('session/after-model', answeredRequest);
    if (answeredRequest.stop !== undefined) {
      this.stop(answeredRequest.stop);
      return 'halt';
    }

    const { text: replyText, toolCalls } = answeredRequest.answer;
    this.append({ role: 'assistant', text: replyText, toolCalls, timestamp: Date.now() });
    //M 模型本步未发起任何工具调用，说明已产出现实最终回复，切为 done 并结束主循环。
    if (toolCalls.length === 0) {
      this.row.reply = replyText;
      this.transition('done');
      return 'halt';
    }

    //M 仍有工具调用请求，顺次过关口三/关口四执行后再进入下一步推理。
    return this.executeToolCalls(toolCalls, abortSignal);
  }

  /**
   * 顺序执行本轮模型请求的一组工具调用，逐个经关口三（before-tool）与关口四（after-tool）审查后写入历史。
   * @param toolCalls 模型本步发起的工具调用列表。
   * @param abortSignal 本轮运行的中止控制信号。
   * @returns 若关口四写入 stop 则返回 `'halt'`，全部执行完毕返回 `'continue'`。
   */
  private async executeToolCalls(
    toolCalls: readonly ToolCall[],
    abortSignal: AbortSignal,
  ): Promise<'continue' | 'halt'> {
    for (const toolCall of toolCalls) {
      const toolOutcome = await this.ctx.tools.execute(toolCall, this, abortSignal);  //M 执行单个工具并获结果
      const toolDone: ToolDone = { session: this, call: toolCall, outcome: toolOutcome };
      await this.ctx.serial('session/after-tool', toolDone);  //M 关口四：入历史前允许审查工具结果
      this.append({
        role: 'toolResult',                   /** 工具执行结果角色标识 */
        text: toolDone.outcome.text,          /** 经关口四审查后的输出文本 */
        toolCallId: toolCall.id,              /** 关联的工具调用 ID */
        isError: toolDone.outcome.isError,    /** 是否为工具报错结果 */
        timestamp: Date.now(),                /** 结果入历史的毫秒时间戳 */
      });
      //G 若关口四要求立即喊停整轮会话，不再执行后续工具或下一步推理。
      if (toolDone.stop !== undefined) {
        this.stop(toolDone.stop);
        return 'halt';
      }
    }
    return 'continue';
  }

  /**
   * 向会话内存历史追加一条消息，并触发 `session/new-message` 不可拦截通知事件。
   * @param newMessage 待入历史的结构化会话消息。
   */
  private append(newMessage: SessionMessage): void {
    this.messages.push(newMessage);
    this.ctx.emit('session/new-message', this, newMessage);
  }

  /**
   * 切换会话状态并在状态确实变化时广播 `session/change` 通知事件（同状态幂等跳过）。
   * @param nextState 目标会话状态。
   */
  private transition(nextState: SessionState): void {
    const prevState = this.row.state;
    if (prevState === nextState) return;

    this.row.state = nextState;
    this.ctx.emit('session/change', this, prevState);
  }
}

/** Cordis 会话管理服务：创建、复用、按 LRU 上限淘汰与索引会话实例。 */
export class Sessions extends cordis.Service {
  static readonly inject = ['tools'];                              /** 声明前置依赖 tools 骨架服务 */
  private readonly sessionRecords = new Map<string, Session>();    /** sessionId → 会话实例的 LRU 缓存 */
  private readonly maxCachedSessions: number;                      /** 内存中保留的最近会话上限 */

  /**
   * 初始化会话管理服务并配置 LRU 缓存容量上限。
   * @param ctx Cordis 上下文句柄。
   * @param sessionsOptions 可选配置（如 maxCached 最大内存缓存会话数）。
   */
  constructor(ctx: cordis.Context, sessionsOptions?: { readonly maxCached?: number }) {
    super(ctx, 'sessions');
    this.maxCachedSessions = sessionsOptions?.maxCached ?? sessionHelpers.DEFAULT_MAX_CACHED_SESSIONS;
  }

  /**
   * 创建或复用内存会话实例（支持从数据库种子恢复），刷新 LRU 访问顺序并按上限淘汰最旧空闲会话。
   * @param createOptions 可选会话 ID、类型、模型及持久化种子数据。
   * @returns 创建或复用的 Session 实例。
   */
  create(createOptions?: CreateSessionOptions): Session {
    //M 未传入 id 时生成随机 8 位十六进制 ses_ 会话编号。
    const sessionId = createOptions?.id ?? `ses_${crypto.randomBytes(4).toString('hex')}`;
    const existingSession = this.sessionRecords.get(sessionId);  //M 命中已缓存会话则刷新模型与 LRU 顺序
    if (existingSession !== undefined) {
      if (createOptions?.model !== undefined) {
        existingSession.row.model = createOptions.model;
      }
      sessionHelpers.touchLruEntry(this.sessionRecords, sessionId, existingSession);
      return existingSession;
    }

    //M 构造新会话实例：若含持久化历史消息切片种子则回填，并按容量淘汰最旧空闲会话。
    const initialSessionRow = sessionHelpers.buildInitialSessionRow(sessionId, createOptions);
    const createdSession = new Session(this.ctx, initialSessionRow);
    if (createOptions?.seed?.messages !== undefined) {
      createdSession.messages.push(...createOptions.seed.messages);
    }
    sessionHelpers.touchLruEntry(this.sessionRecords, sessionId, createdSession);
    sessionHelpers.evictOldestIdleSessions(this.sessionRecords, this.maxCachedSessions);
    return createdSession;
  }

  /**
   * 按会话 ID 查询缓存中的会话实例，命中时同步刷新其 LRU 活跃顺序。
   * @param sessionId 目标会话唯一 ID。
   * @returns 命中的 Session 实例；未命中返回 undefined。
   */
  get(sessionId: string): Session | undefined {
    const cachedSession = this.sessionRecords.get(sessionId);
    //M 命中即把该条目移至 Map 末尾，维持近期活跃度顺序。
    if (cachedSession !== undefined) {
      sessionHelpers.touchLruEntry(this.sessionRecords, sessionId, cachedSession);
    }
    return cachedSession;
  }

  /**
   * 手动淘汰指定非运行中的缓存会话（正在 running 的会话受保护禁止淘汰）。
   * @param sessionId 目标会话唯一 ID。
   * @returns 成功淘汰返回 true；不存在或仍在运行返回 false。
   */
  evict(sessionId: string): boolean {
    const cachedSession = this.sessionRecords.get(sessionId);
    //G 保护正在执行模型/工具循环的会话，禁止强行逐出缓存。
    if (cachedSession === undefined || cachedSession.row.state === 'running') return false;

    return this.sessionRecords.delete(sessionId);
  }

  /**
   * 列出当前内存缓存中全部会话的状态行快照（按 LRU 顺序排列）。
   * @returns 会话状态行数组。
   */
  list(): SessionRow[] {
    return [...this.sessionRecords.values()].map((sessionEntry) => sessionEntry.row);
  }
}
