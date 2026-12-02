/**
 * src8 会话骨架服务（Cordis Service: sessions）：
 * 管理会话状态机与模型/工具三段式循环，严格区分 serial（前置/后置关口）、first（call-model 收口）与 emit（纯通知）。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import * as contractMod from './Contract.ts';
import type { ToolDone } from './Tools.ts';
import type {
  CreateSessionOptions, ModelAnswer, ModuleManifest, SessionMessage,
  SessionMeta, SessionRow, SessionState, ToolCall, ToolSummary,
} from './Types.ts';

declare module 'cordis' {
  interface Context {
    sessions: Sessions;  /** 会话骨架服务实例 */
  }
  interface Events {
    'session/before-model'(request: ChatRequest): void | Promise<void>;                    /** 关口一：前置改写或拦停 */
    'session/call-model'(request: ChatRequest): boolean | void | Promise<boolean | void>;  /** 执行：首个模型回写收口 */
    'session/after-model'(request: AnsweredRequest): void | Promise<void>;                 /** 关口二：模型后审查回答 */
    'session/after-tool'(done: ToolDone): void | Promise<void>;                            /** 关口四：工具后审查结果 */
    'session/new-message'(session: Session, message: SessionMessage): void;                /** 通知：会话新增消息 */
    'session/change'(session: Session, prevState: SessionState): void;                     /** 通知：会话状态变更 */
  }
}

/** 模型调用三段式（before-model / call-model / after-model）流转的对话请求载荷。 */
export interface ChatRequest {
  readonly session: Session;              /** 当前关联的会话实例 */
  readonly model: string;                 /** 目标模型标识（如 provider/model） */
  readonly system: string[];              /** 注入的系统提示词列表 */
  readonly tools: ToolSummary[];          /** 本轮可用的工具 Schema 清单 */
  readonly messages: SessionMessage[];    /** 本轮发送给模型的消息历史 */
  readonly signal: AbortSignal;           /** 本轮运行的中止控制信号 */
  stop?: string;                          /** 非空时由关口拦停整轮会话的原因 */
  answer?: ModelAnswer;                   /** 模型 Service 在 session/call-model 阶段回写的结构化回复 */
}

/** 关口二（session/after-model）审查阶段的对话请求载荷（已保证填充 answer）。 */
export interface AnsweredRequest extends ChatRequest {
  answer: ModelAnswer;  /** 执行阶段（session/call-model）已回写确认的模型回复结果 */
}

/** Sessions 服务初始化可选配置。 */
export interface SessionsConfig {
  readonly maxCached?: number;  /** 内存中保留的最近会话上限（默认 200） */
}

/** 单场会话防极端死循环的安全兜底上限。 */
const MAX_LOOP_STEPS = 9999;

/** 默认内存中保留的最近会话上限。 */
const DEFAULT_MAX_CACHED_SESSIONS = 200;

/**
 * 依据 CreateSessionOptions 构建初始 SessionRow（过滤原型污染键并归一初始状态）。
 * @param id 会话唯一 ID。
 * @param options 创建与恢复选项。
 * @returns 初始会话状态行快照。
 */
function buildInitialSessionRow(id: string, options?: CreateSessionOptions): SessionRow {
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
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') { continue; }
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
function touchLru<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
}

/** 单场会话实例：持有消息历史与推进主循环。 */
export class Session {
  readonly row: SessionRow;                                /** 当前会话状态行快照 */
  readonly messages: SessionMessage[] = [];                /** 会话内存消息历史 */
  private readonly ctx: cordis.Context;                    /** Cordis 上下文句柄 */
  private abortController: AbortController | undefined;    /** 本轮运行的中止控制器 */

  /**
   * 构造单场会话实例（由 Sessions.create 统一创建与缓存）。
   * @param ctx Cordis 上下文句柄。
   * @param row 初始或恢复的会话状态行。
   */
  constructor(ctx: cordis.Context, row: SessionRow) {
    this.ctx = ctx;
    this.row = row;
  }

  /**
   * 追加一条用户消息并广播 session/new-message 通知。
   * @param text 用户输入消息文本。
   */
  send(text: string): void {
    this.append({ role: 'user', text, timestamp: Date.now() });
  }

  /**
   * 外部或关口主动喊停本轮会话：中止进行中的异步请求并切为 stopped。
   * @param reason 终止原因说明。
   */
  stop(reason: string): void {
    if (this.abortController !== undefined) { this.abortController.abort(); }
    this.row.reply = reason;
    this.transition('stopped');
  }

  /**
   * 读取插件写入 session.row.meta 的自定义扩展字段。
   * @param key 元数据键名。
   * @returns 元数据值；不存在返回 undefined。
   */
  getMeta<T = unknown>(key: string): T | undefined {
    if (!Object.hasOwn(this.row.meta, key)) return undefined;

    return this.row.meta[key] as T;
  }

  /**
   * 向 session.row.meta 写入插件自定义扩展键值对（禁止原型污染保留键）。
   * @param key 元数据键名。
   * @param value 可序列化的扩展数据。
   */
  setMeta(key: string, value: unknown): void {
    //G 拒绝写入原型污染保留键，确保会话元数据字典安全。
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`非法会话元数据键名：${key}`);
    }
    this.row.meta[key] = value;
  }

  /**
   * 推进会话主循环直到产回复、被关口喊停、达兜底上限或异常收敛为 failed。
   * @returns 推进完成后的最终会话状态行快照。
   */
  async run(): Promise<SessionRow> {
    //G 防止同一会话实例并发重入主循环。
    if (this.row.state === 'running') return this.row;

    this.abortController = new AbortController();
    const abortSignal = this.abortController.signal;  //M 本轮运行中止信号
    this.transition('running');

    try {
      for (let step = 0; step < MAX_LOOP_STEPS; step += 1) {
        const stepOutcome = await this.runOneStep(abortSignal);
        if (stepOutcome === 'halt') return this.row;
      }
      this.row.reply = '停止：达到最大循环步数上限';
      this.transition('stopped');
      return this.row;
    } catch (loopError: unknown) {
      //G 捕获主循环未预料异常并收敛为 failed 状态，避免未处理拒绝拖垮进程。
      let detail = String(loopError);
      if (loopError instanceof Error) { detail = loopError.message; }
      this.row.reply = detail;
      this.transition('failed');
      return this.row;
    }
  }

  /**
   * 执行单步模型推理循环：依次经过 before-model（前置）、call-model（执行）与 after-model（后置），按需分派工具。
   * @param abortSignal 本轮运行的中止控制信号。
   * @returns `'continue'` 继续下一步，`'halt'` 本轮终止。
   */
  private async runOneStep(abortSignal: AbortSignal): Promise<'continue' | 'halt'> {
    if (this.row.state !== 'running' || abortSignal.aborted) return 'halt';

    this.row.steps += 1;
    const chatRequest: ChatRequest = {
      session: this,                                       /** 当前关联的会话实例 */
      model: this.row.model,                               /** 本轮使用的模型标识 */
      system: [],                                          /** 待插件注入的系统提示词数组 */
      tools: this.ctx.tools.listForKind(this.row.kind),    /** 当前会话类型可见的工具清单 */
      messages: [...this.messages],                        /** 截至本步的历史消息拷贝 */
      signal: abortSignal,                                 /** 本轮运行的中止控制信号 */
    };

    //M 阶段一（前置关口）：仅询问各插件是否要改写提示词/上下文或拦停，绝不在此调模型。
    await this.ctx.serial('session/before-model', chatRequest);
    if (chatRequest.stop !== undefined) {
      this.stop(chatRequest.stop);
      return 'halt';
    }

    //M 阶段二（模型执行）：以 first 语义触发 session/call-model，首个回写并收口的模型服务立即结束。
    await contractMod.dispatchFirst(this.ctx, 'session/call-model', chatRequest);
    if (chatRequest.stop !== undefined) {
      this.stop(chatRequest.stop);
      return 'halt';
    }
    //G 无任何模型服务回写 answer 时显式收敛为 failed（严禁假回复兜底）。
    if (chatRequest.answer === undefined) {
      this.row.reply = '失败：未挂载响应 session/call-model 的模型服务';
      this.transition('failed');
      return 'halt';
    }

    //M 阶段三（后置关口）：模型返回后允许各插件审查、改写或拦停。
    const answeredRequest: AnsweredRequest = { ...chatRequest, answer: chatRequest.answer };
    await this.ctx.serial('session/after-model', answeredRequest);
    if (answeredRequest.stop !== undefined) {
      this.stop(answeredRequest.stop);
      return 'halt';
    }

    const { text: replyText, toolCalls } = answeredRequest.answer;
    this.append({ role: 'assistant', text: replyText, toolCalls, timestamp: Date.now() });
    if (toolCalls.length === 0) {
      this.row.reply = replyText;
      this.transition('done');
      return 'halt';
    }
    return this.executeToolCalls(toolCalls, abortSignal);
  }

  /**
   * 顺序执行模型请求的工具调用，逐个经关口三/关口四审查并写入历史。
   * @param toolCalls 模型本步发起的工具调用列表。
   * @param abortSignal 本轮运行的中止控制信号。
   * @returns 关口四喊停返回 `'halt'`，否则返回 `'continue'`。
   */
  private async executeToolCalls(
    toolCalls: readonly ToolCall[],
    abortSignal: AbortSignal,
  ): Promise<'continue' | 'halt'> {
    for (const toolCall of toolCalls) {
      const toolOutcome = await this.ctx.tools.execute(toolCall, this, abortSignal);
      const toolDone: ToolDone = { session: this, call: toolCall, outcome: toolOutcome };
      await this.ctx.serial('session/after-tool', toolDone);
      this.append({
        role: 'toolResult', text: toolDone.outcome.text, toolCallId: toolCall.id,
        isError: toolDone.outcome.isError, timestamp: Date.now(),
      });
      if (toolDone.stop !== undefined) {
        this.stop(toolDone.stop);
        return 'halt';
      }
    }
    return 'continue';
  }

  /**
   * 向会话内存历史追加消息并广播 session/new-message 通知。
   * @param newMessage 待追加的结构化会话消息。
   */
  private append(newMessage: SessionMessage): void {
    this.messages.push(newMessage);
    this.ctx.emit('session/new-message', this, newMessage);
  }

  /**
   * 切换会话状态并在状态变化时广播 session/change 通知。
   * @param nextState 目标会话状态。
   */
  private transition(nextState: SessionState): void {
    const prevState = this.row.state;
    if (prevState === nextState) return;

    this.row.state = nextState;
    this.ctx.emit('session/change', this, prevState);
  }
}

/** Cordis 会话管理服务：创建、复用、LRU 淘汰与索引会话实例。 */
export class Sessions extends cordis.Service {
  static readonly inject = ['tools'];                              /** 声明前置依赖 tools 骨架服务 */

  /** 模块自声明能力清单：声明模型/工具六大事件语义与允许外部调用的会话管理方法白名单。 */
  static readonly manifest: ModuleManifest = {
    name: 'sessions',                                             /** 模块唯一名称 */
    serviceKey: 'sessions',                                       /** 挂载到 Cordis 上下文的服务键名 */
    summary: '管理会话状态机与模型/工具主循环，驱动 serial / first / emit 三类事件',    /** 模块核心职责 */
    inject: ['tools'],                                            /** 依赖 tools 骨架服务 */
    emits: [
      { event: 'session/before-model', mode: 'serial', description: '关口一：模型调用前改写上下文或拦停' },
      { event: 'session/call-model', mode: 'first', description: '执行阶段：首个给出回复的模型服务立即收口' },
      { event: 'session/after-model', mode: 'serial', description: '关口二：模型返回后审查或改写回答' },
      { event: 'session/after-tool', mode: 'serial', description: '关口四：工具执行后审查或改写结果' },
      { event: 'session/new-message', mode: 'emit', description: '通知：会话追加新消息后广播' },
      { event: 'session/change', mode: 'emit', description: '通知：会话状态迁移后广播' },
    ],                                                            /** 发出事件清单 */
    listens: [],                                                  /** 监听事件清单 */
    exports: [
      { name: 'create', kind: 'method', description: '创建或按 ID 复用内存会话实例' },
      { name: 'get', kind: 'method', description: '按会话 ID 获取缓存中的会话实例' },
      { name: 'list', kind: 'method', description: '列出内存中全部会话的状态行快照' },
    ],                                                            /** 对外服务成员白名单 */
  };

  private readonly sessionRecords = new Map<string, Session>();    /** sessionId → 会话实例 LRU 表 */
  private readonly maxCachedSessions: number;                      /** 内存保留会话上限 */

  /**
   * 初始化会话管理服务、配置 LRU 缓存上限并安装边界防火墙。
   * @param ctx Cordis 上下文句柄。
   * @param options 可选配置（如 maxCached）。
   */
  constructor(ctx: cordis.Context, options?: SessionsConfig) {
    super(ctx, 'sessions');
    this.maxCachedSessions = options?.maxCached ?? DEFAULT_MAX_CACHED_SESSIONS;
    contractMod.installServiceBoundary(ctx, this, Sessions.manifest);
  }

  /**
   * 创建或复用内存会话实例，并按容量上限淘汰最旧空闲会话。
   * @param options 可选会话 ID、类型、模型与种子数据。
   * @returns 创建或复用的 Session 实例。
   */
  create(options?: CreateSessionOptions): Session {
    const sessionId = options?.id ?? `ses_${crypto.randomBytes(4).toString('hex')}`;
    const existing = this.sessionRecords.get(sessionId);
    //M 命中已有会话时按需覆盖模型并刷新 LRU 顺位，避免重复创建同 ID 会话。
    if (existing !== undefined) {
      if (options?.model !== undefined) { existing.row.model = options.model; }
      touchLru(this.sessionRecords, sessionId, existing);
      return existing;
    }

    const created = new Session(this.ctx, buildInitialSessionRow(sessionId, options));
    if (options?.seed?.messages !== undefined) { created.messages.push(...options.seed.messages); }
    touchLru(this.sessionRecords, sessionId, created);
    this.evictExcessIdle();
    return created;
  }

  /**
   * 按会话 ID 查询缓存中的会话实例并刷新 LRU 顺序。
   * @param sessionId 目标会话 ID。
   * @returns 命中的 Session 实例或 undefined。
   */
  get(sessionId: string): Session | undefined {
    const cached = this.sessionRecords.get(sessionId);
    if (cached !== undefined) { touchLru(this.sessionRecords, sessionId, cached); }
    return cached;
  }

  /**
   * 列出当前内存缓存中全部会话的状态行快照。
   * @returns 内存会话状态行快照数组。
   */
  list(): SessionRow[] {
    return [...this.sessionRecords.values()].map((item) => item.row);
  }

  /** 当缓存超过上限时，从最旧条目开始淘汰非 running 会话。 */
  private evictExcessIdle(): void {
    if (this.sessionRecords.size <= this.maxCachedSessions) return;

    for (const [id, session] of this.sessionRecords.entries()) {
      if (this.sessionRecords.size <= this.maxCachedSessions) { break; }
      //G 仅淘汰非 running 会话，避免驱逐正在推进主循环的活跃实例。
      if (session.row.state !== 'running') { this.sessionRecords.delete(id); }
    }
  }
}
