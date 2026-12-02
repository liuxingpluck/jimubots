/**
 * src8 堆栈式缩进日志文档插件（Cordis Service: stackLogger，模块名 stack-logger）：
 * 订阅骨架全部核心事件，实时拼装带空格缩进与列对齐的树形调用栈文本，并写入 <dataDir>/logs/src8-stack-latest.md。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as contractMod from '../Contract.ts';
import type { AnsweredRequest, ChatRequest, Session } from '../Sessions.ts';
import type { ToolDone, ToolGate } from '../Tools.ts';
import type { ConfigSnapshot, ModuleManifest, SessionMessage, SessionState } from '../Types.ts';

declare module 'cordis' {
  interface Context {
    stackLogger: StackLogger;  /** 堆栈日志文档服务实例 */
  }
}

/** 单条缩进堆栈日志条目。 */
interface StackLogEntry {
  readonly offsetMs: number;    /** 距应用启动的毫秒偏移 */
  readonly depth: number;       /** 树形缩进层级（0 为根节点） */
  readonly tag: string;         /** 事件或阶段固定宽标签 */
  readonly detail: string;      /** 对齐展示的详情正文 */
}

/** 左侧标签列固定宽度（保证全篇文档垂直对齐）。 */
const TAG_COLUMN_WIDTH = 28;

/**
 * 将毫秒偏移格式化为 `[MM:SS.mmm]` 固定宽时间戳。
 * @param offsetMs 距启动时间的毫秒差值。
 * @returns 格式化后的时间戳字符串。
 */
function formatOffsetMs(offsetMs: number): string {
  const safeMs = Math.max(0, Math.floor(offsetMs));
  const totalSeconds = Math.floor(safeMs / 1000);
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  const millis = String(safeMs % 1000).padStart(3, '0');
  return `[${minutes}:${seconds}.${millis}]`;
}

/**
 * 将任意文本压平为单行摘要并截断至指定最大长度（供日志列对齐）。
 * @param rawText 原始多行文本。
 * @param maxLen 允许的最大字符数。
 * @returns 单行紧凑摘要文本。
 */
function toSingleLinePreview(rawText: string, maxLen: number): string {
  const compact = rawText.replace(/\s+/gu, ' ').trim();
  if (compact.length <= maxLen) return compact;

  return `${compact.slice(0, maxLen)}…`;
}

/**
 * 将全部日志条目渲染为带树形缩进与纵列对齐的 Markdown 堆栈文档。
 * @param startedAtIso 启动时间 ISO 字符串。
 * @param entries 已记录的堆栈条目列表。
 * @returns 完整 Markdown 文档正文。
 */
function renderStackDocument(startedAtIso: string, entries: readonly StackLogEntry[]): string {
  const lines: string[] = [
    `# src8 执行堆栈日志（${startedAtIso}）`,
    '',
    '```text',
  ];  //M 输出文档行数组
  for (const entry of entries) {
    const timeCol = formatOffsetMs(entry.offsetMs);
    const indent = '  '.repeat(entry.depth);
    let prefix = '▶ ';
    if (entry.depth > 0) {
      prefix = '├─ ';
    }
    const leftPart = `${indent}${prefix}${entry.tag}`;
    const paddedLeft = leftPart.padEnd(TAG_COLUMN_WIDTH + entry.depth * 2, ' ');
    lines.push(`${timeCol} ${paddedLeft}  ${entry.detail}`);
  }
  lines.push('```', '');
  return lines.join('\n');
}

/** Cordis 堆栈日志服务：监听全部事件并自动落盘对齐的树形调用栈文档。 */
export class StackLogger extends cordis.Service {
  static readonly inject = ['resources'];  /** 声明前置依赖 resources 服务 */

  /** 模块自声明能力清单：订阅全生命周期事件，对外仅暴露落盘路径查询与手动冲刷。 */
  static readonly manifest: ModuleManifest = {
    name: 'stack-logger',                                                          /** 模块唯一名称 */
    serviceKey: 'stackLogger',                                                     /** 挂载到 Cordis 上下文的服务键名 */
    summary: '监听核心事件并输出带空格缩进与列对齐的堆栈日志文档',                  /** 模块核心职责 */
    inject: ['resources'],                                                         /** 依赖 resources 获取日志目录 */
    emits: [],                                                                     /** 本模块不主动发出事件 */
    listens: [
      { event: 'app/ready', handler: 'onAppReady', description: '记录装配完成与全部在线模块清单' },
      { event: 'resources/config-reloaded', handler: 'onConfigReloaded', description: '记录配置重载事件' },
      { event: 'session/new-message', handler: 'onNewMessage', description: '记录新增用户/助手/工具消息' },
      { event: 'session/change', handler: 'onSessionChange', description: '记录会话状态跃迁并在结束时落盘文档' },
      { event: 'session/before-model', handler: 'onBeforeModel', description: '记录关口一（前置改写）' },
      { event: 'session/call-model', handler: 'onCallModel', description: '记录执行阶段（模型调用）' },
      { event: 'session/after-model', handler: 'onAfterModel', description: '记录关口二（模型返回审查）' },
      { event: 'session/before-tool', handler: 'onBeforeTool', description: '记录关口三（工具执行前审查）' },
      { event: 'session/after-tool', handler: 'onAfterTool', description: '记录关口四（工具执行后审查）' },
    ],                                                                             /** 监听事件清单 */
    exports: [
      { name: 'getLogPath', kind: 'method', description: '获取最新堆栈日志文档的完整磁盘路径' },
      { name: 'flush', kind: 'method', description: '立即将当前堆栈日志渲染并写入磁盘文档' },
      { name: 'renderText', kind: 'method', description: '返回当前已记录的对齐堆栈日志文本' },
    ],                                                                             /** 对外服务成员白名单 */
  };

  private readonly startedAtMs = Date.now();                        /** 应用启动毫秒时间戳 */
  private readonly startedAtIso = new Date().toISOString();         /** 启动 ISO 时间戳 */
  private readonly entries: StackLogEntry[] = [];                   /** 已采集的堆栈日志条目 */
  private readonly logPath: string;                                 /** 堆栈文档输出路径 */

  /**
   * 构造并挂载堆栈日志服务：初始化输出路径、安装边界防火墙、自登记清单并订阅全量事件。
   * @param ctx Cordis 上下文容器。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'stackLogger');
    const logsDir = ctx.resources.getRuntimeDir('logs');
    this.logPath = path.join(logsDir, 'src8-stack-latest.md');
    contractMod.installServiceBoundary(ctx, this, StackLogger.manifest);
    contractMod.registerModuleManifest(ctx.resources, StackLogger.manifest);

    this.pushEntry(0, 'app/boot', `dataDir=${ctx.resources.root} config=${ctx.resources.configPath}`);
    ctx.on('app/ready', (argv: string[]) => this.onAppReady(argv));
    ctx.on('resources/config-reloaded', (cfg: ConfigSnapshot) => this.onConfigReloaded(cfg));
    ctx.on('session/new-message', (session: Session, msg: SessionMessage) => this.onNewMessage(session, msg));
    ctx.on('session/change', (session: Session, prev: SessionState) => this.onSessionChange(session, prev));
    ctx.on('session/before-model', (req: ChatRequest) => this.onBeforeModel(req));
    ctx.on('session/call-model', (req: ChatRequest) => this.onCallModel(req), { prepend: true });
    ctx.on('session/after-model', (req: AnsweredRequest) => this.onAfterModel(req));
    ctx.on('session/before-tool', (gate: ToolGate) => this.onBeforeTool(gate));
    ctx.on('session/after-tool', (done: ToolDone) => this.onAfterTool(done));
  }

  /**
   * 获取堆栈日志文档的完整磁盘路径。
   * @returns 堆栈文档绝对路径。
   */
  getLogPath(): string {
    return this.logPath;
  }

  /**
   * 渲染当前已采集的全部堆栈日志为对齐文本。
   * @returns 对齐格式化后的 Markdown 文档文本。
   */
  renderText(): string {
    return renderStackDocument(this.startedAtIso, this.entries);
  }

  /**
   * 立即将当前堆栈日志渲染并写入磁盘文档。
   * @returns 写入成功的文档绝对路径。
   */
  flush(): string {
    fs.writeFileSync(this.logPath, this.renderText(), 'utf8');
    return this.logPath;
  }

  /**
   * 追加一条带时间偏移与缩进层级的堆栈日志记录。
   * @param depth 树形缩进深度。
   * @param tag 事件或阶段标签。
   * @param detail 详情说明文本。
   */
  private pushEntry(depth: number, tag: string, detail: string): void {
    this.entries.push({
      offsetMs: Date.now() - this.startedAtMs,  /** 距启动毫秒偏移 */
      depth,                                    /** 树形缩进深度 */
      tag,                                      /** 固定宽标签名 */
      detail,                                   /** 对齐详情说明 */
    });
  }

  /**
   * 响应 app/ready 事件：记录已装配模块清单与事件绑定总数并落盘。
   * @param argv 透传的命令行参数切片。
   */
  private onAppReady(argv: string[]): void {
    const manifests = this.ctx.resources.listModuleManifests();
    for (const item of manifests) {
      this.pushEntry(1, `module/${item.name}`, `exports=[${item.exports.map((e) => e.name).join(',')}]`);
    }
    this.pushEntry(1, 'event [emit] app/ready', `manifests=${String(manifests.length)} argv=${String(argv.length)}`);
    this.flush();
  }

  /**
   * 响应 resources/config-reloaded 事件：记录供应商与机器人数量。
   * @param cfg 重载后的配置快照。
   */
  private onConfigReloaded(cfg: ConfigSnapshot): void {
    const provCount = Object.keys(cfg.providers).length;
    const summary = `providers=${String(provCount)} bots=${String(cfg.bots.length)}`;
    this.pushEntry(1, 'event [emit] resources/config-reloaded', summary);
    this.flush();
  }

  /**
   * 响应 session/new-message 事件：记录消息角色与单行预览。
   * @param session 所属会话实例。
   * @param msg 新增消息对象。
   */
  private onNewMessage(session: Session, msg: SessionMessage): void {
    const preview = toSingleLinePreview(msg.text, 48);
    this.pushEntry(1, 'event [emit] session/new-message', `id=${session.row.id} role=${msg.role} text="${preview}"`);
  }

  /**
   * 响应 session/change 事件：记录状态跃迁，并在会话收敛结束时立即落盘文档。
   * @param session 所属会话实例。
   * @param prev 变更前的会话状态。
   */
  private onSessionChange(session: Session, prev: SessionState): void {
    this.pushEntry(
      1,
      'event [emit] session/change',
      `id=${session.row.id} ${prev} -> ${session.row.state} steps=${String(session.row.steps)}`,
    );
    //M 会话进入终态时自动冲刷落盘，保证日志文档始终包含最新完整调用链。
    if (session.row.state === 'done' || session.row.state === 'stopped' || session.row.state === 'failed') {
      this.flush();
    }
  }

  /**
   * 响应 session/before-model 事件：记录步骤号、系统提示词条数与消息条数。
   * @param req 关口一对话请求载荷。
   */
  private onBeforeModel(req: ChatRequest): void {
    const step = String(req.session.row.steps);
    const detail = `step=#${step} model=${req.model}`
      + ` system=${String(req.system.length)} msgs=${String(req.messages.length)}`;
    this.pushEntry(2, 'event [serial] session/before-model', detail);
  }

  /**
   * 响应 session/call-model 事件（prepend 只记录不返回 true，确保不抢断模型执行）。
   * @param req 执行阶段对话请求载荷。
   */
  private onCallModel(req: ChatRequest): void {
    this.pushEntry(
      2,
      'event [first] session/call-model',
      `step=#${String(req.session.row.steps)} model=${req.model} tools=${String(req.tools.length)}`,
    );
  }

  /**
   * 响应 session/after-model 事件：记录模型回复长度与工具调用次数。
   * @param req 关口二已回复对话载荷。
   */
  private onAfterModel(req: AnsweredRequest): void {
    const preview = toSingleLinePreview(req.answer.text, 48);
    this.pushEntry(
      2,
      'event [serial] session/after-model',
      `toolCalls=${String(req.answer.toolCalls.length)} reply="${preview}"`,
    );
  }

  /**
   * 响应 session/before-tool 事件：记录待执行工具名称与拦截状态。
   * @param gate 关口三工具拦截载荷。
   */
  private onBeforeTool(gate: ToolGate): void {
    this.pushEntry(3, 'event [serial] session/before-tool', `tool=${gate.call.name} id=${gate.call.id}`);
  }

  /**
   * 响应 session/after-tool 事件：记录工具产出摘要与错误标志。
   * @param done 关口四工具结果载荷。
   */
  private onAfterTool(done: ToolDone): void {
    const preview = toSingleLinePreview(done.outcome.text, 40);
    this.pushEntry(
      3,
      'event [serial] session/after-tool',
      `tool=${done.call.name} isError=${String(done.outcome.isError)} out="${preview}"`,
    );
  }
}
