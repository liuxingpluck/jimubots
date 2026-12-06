// @ts-check
/**
 * 积木 AI 单会话两级切片日志接管器（归属 Sessions 体系，从 Bus.ts 剥离出的会话日志耦合）：
 * 1. 核心职责：实现 BusTraceSink 扩展钩子，自动推导会话编号、在总日志按会话记一次 [SESSION] 指针、
 *    在新建会话首行输出 [ENTRY] 入口轨迹，并将该会话全部细节路由落盘至 logs/sessions/<id>.log；
 * 2. 兼容口径：与既有 /api/sessions/:id/log 格式、前端时间轨迹/链路矩阵三视图及全部探针 100% 兼容；
 * 3. 核心导出：runInSessionScope / SessionTraceSink（由 src/sessions/Sessions.js 挂载与卸载）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as tracer from '../trace/Tracer.ts';
import * as recordUtils from '../utils/RecordUtils.js';

/**
 * 在合法会话编号对应的 Bus 异步作用域内执行回调（非法会话 ID 时透传直跑不污染作用域）。
 * 调用方：由 src/sessions/Sessions.js 的 Session.send / stop / switchCurrentBot / run 调用。
 * @template T
 * @param {{ readonly bus: import('../Bus.ts').Bus, readonly sessionId: string, readonly fn: () => T }} input 入参。
 * @returns {T} 回调执行返回值。
 */
export function runInSessionScope(input) {
  if (!recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)) return input.fn();

  return input.bus.RunWithScope({ scopeId: input.sessionId, fn: input.fn });
}

/**
 * 从跨插件方法调用的实参列表中提取归属会话编号（仅对 sessions/sessionStore 匹配裸字符串防误伤路径）。
 * @param {{ readonly plugin?: string, readonly args?: readonly unknown[] }} input 目标服务键名与实参列表。
 * @returns {string} 合法会话编号或空串。
 */
function extractSessionIdFromArgs(input) {
  if (input.args === undefined) return '';

  for (const arg of input.args) {
    if (typeof arg === 'string') {
      // 仅对 sessions/sessionStore 的字符串实参按会话 ID 匹配，防文件路径或配置名误匹配。
      if (input.plugin === 'sessions' || input.plugin === 'sessionStore') {
        const directSid = tracer.ExtractSessionId(arg);
        if (directSid.length > 0) return directSid;
      }
      continue;
    }
    const extractedSid = tracer.ExtractSessionId(arg);
    if (extractedSid.length > 0) return extractedSid;
  }
  return '';
}

/**
 * 单会话两级切片日志接管器类型契约。
 * @typedef {import('../types/BusTypes.ts').BusTraceSink} BusTraceSink
 */

/**
 * 单会话两级切片日志接管器：挂载到 Bus.setTraceSink，将带会话归属的日志切片至 logs/sessions/<id>.log。
 * 调用方：由 src/Sessions.js 的 Sessions.constructor 在挂载阶段实例化并注册。
 * @implements {BusTraceSink}
 */
export class SessionTraceSink {
  /**
   * 构造单会话切片日志接管器（从 Bus 日志根目录推导 sessions 子目录）。
   * 调用方：由 src/Sessions.js 的 Sessions.constructor 在挂载阶段实例化并登记到 Bus。
   * @param {{ readonly bus: import('../Bus.ts').Bus }} deps 强类型总线门面依赖。
   */
  constructor(deps) {
    /**
     * 强类型总线门面引用（用于复用总日志输出与控制台/观察回调）。
     * @private
     * @readonly
     * @type {import('../Bus.ts').Bus}
     */
    this.bus = deps.bus;
    let sessionsDir = '';                                                      // 单会话切片日志子目录绝对路径
    if (deps.bus.logDirPath.length > 0) {
      sessionsDir = path.join(deps.bus.logDirPath, 'sessions');
    }
    /**
     * 单会话切片日志子目录绝对路径（禁用落盘时为空串）。
     * @private
     * @readonly
     * @type {string}
     */
    this.sessionsLogDirPath = sessionsDir;
    /**
     * 已在总日志中登记过 [SESSION] 指针的会话编号集合。
     * @private
     * @readonly
     * @type {Set<string>}
     */
    this.announcedSessions = new Set();
    /**
     * 单会话结构化 .trace.jsonl 递增序号状态表（sessionId -> 当前最大 seq）。
     * @private
     * @readonly
     * @type {Map<string, number>}
     */
    this.sessionTraceSeq = new Map();
    /**
     * 单会话切片日志子目录是否已完成懒创建。
     * @private
     * @type {boolean}
     */
    this.sessionsDirReady = false;
  }

  /**
   * 获取指定会话对应的结构化 N 层调用树轨迹文件绝对路径（logs/sessions/<id>.trace.jsonl）。
   * 调用方：由本类 writeRecord 调用。
   * @param {string} sessionId 会话编号。
   * @returns {string} 结构化轨迹文件绝对路径或空串。
   */
  getSessionTracePath(sessionId) {
    if (this.sessionsLogDirPath.length === 0) return '';
    if (!recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) return '';

    return path.join(this.sessionsLogDirPath, `${sessionId}.trace.jsonl`);
  }

  /**
   * 获取指定会话对应的单会话切片日志绝对路径（禁用落盘或编号非法时返回空串）。
   * 调用方：由 src/Sessions.js 的 Sessions.getLogPath 与本类 writeRecord 调用。
   * @param {string} sessionId 会话编号。
   * @returns {string} 切片日志绝对路径或空串。
   */
  getSessionLogPath(sessionId) {
    if (this.sessionsLogDirPath.length === 0) return '';
    if (!recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) return '';

    return path.join(this.sessionsLogDirPath, `${sessionId}.log`);
  }

  /**
   * 推导当前总线调用或事件记录归属的合法会话编号（优先当前异步作用域，再从实参/返回值/载荷中提取）。
   * 调用方：由 src/Bus.ts 在记录 CALL / EMIT / HANDLE 日志前通过 traceSink 钩子调用。
   * @param {import('../types/BusTypes.ts').BusTraceScopeQuery} input 当前作用域与总线调用上下文。
   * @returns {string} 合法会话编号；无会话归属时返回空串。
   */
  resolveScopeId(input) {
    // 跳过返回宿主机绝对路径的元查询，避免本机目录混入单会话切片日志与轨迹。
    if (input.kind === 'CALL' && input.plugin === 'sessions' && input.member === 'getLogPath') {
      return '';
    }
    if (input.kind === 'CALL' && input.plugin === 'resources' && input.member === 'getRuntimeDir') {
      return '';
    }
    if (recordUtils.SAFE_SESSION_ID_RE.test(input.activeScopeId)) return input.activeScopeId;

    if (input.kind === 'CALL') {
      const fromArgs = extractSessionIdFromArgs({ plugin: input.plugin, args: input.args });
      if (fromArgs.length > 0) return fromArgs;
      if (input.result !== undefined) {
        return tracer.ExtractSessionId(input.result);
      }
      return '';
    }
    if (input.kind === 'EMIT' || input.kind === 'HANDLE') {
      return tracer.ExtractSessionId(input.payload);
    }
    return '';
  }

  /**
   * 接管带合法会话归属的总线日志：登记唯一 [SESSION] 指针、按需补打 [ENTRY] 首行并路由至切片文件。
   * 调用方：由 src/Bus.ts 的 writeRecord 方法在分发日志时自动调用。
   * @param {import('../types/BusTypes.ts').BusTraceRecord} record 单条总线追踪日志记录。
   * @returns {boolean} 归属单会话且已切片消费返回 true；全局记录返回 false 交由总日志输出。
   */
  writeRecord(record) {
    if (!recordUtils.SAFE_SESSION_ID_RE.test(record.scopeId)) return false;

    //==========================================================
    //  1. 准备目标会话切片日志文件路径（首次写入懒建目录）
    //==========================================================
    const sessionId = record.scopeId;                                          // 校验通过的目标会话编号
    const sessionLogFile = this.ensureSessionSliceFile(sessionId);             // 切片日志绝对路径（禁落盘为空串）

    //==========================================================
    //  2. 拦截 sessions.create 成功记录，在首行补打 [ENTRY] 入口轨迹
    //==========================================================
    const isSessionCreate =
      record.kind === 'CALL'
      && record.plugin === 'sessions'
      && record.member === 'create'
      && record.error === undefined;
    if (isSessionCreate && !this.announcedSessions.has(sessionId) && record.args !== undefined) {
      const entryLine = tracer.FormatOptionalEntryLine({ args: record.args });
      if (entryLine.length > 0) {
        this.announceSessionPointer(sessionId);
        this.bus.WriteDirectLine({ line: entryLine, targetFile: sessionLogFile });
      }
    }

    //==========================================================
    //  3. 幂等登记总日志 [SESSION] 指针、写入 .log 并同步追加 .trace.jsonl 结构化树轨迹
    //==========================================================
    this.announceSessionPointer(sessionId);
    this.bus.WriteDirectLine({ line: record.line, targetFile: sessionLogFile });
    this.appendStructuredTrace({ sessionId, record });
    return true;
  }

  /**
   * 分配指定会话在 .trace.jsonl 中的单调递增步骤序号（支持重启续聊衔接磁盘已有序号）。
   * @private
   * @param {{ readonly sessionId: string, readonly traceFile: string }} input 会话编号与轨迹文件路径。
   * @returns {number} 递增后的 1 基步骤序号。
   */
  allocateTraceSeq(input) {
    let current = this.sessionTraceSeq.get(input.sessionId);
    if (current === undefined) {
      current = 0;
      if (fs.existsSync(input.traceFile)) {
        try {
          const existingLines = fs.readFileSync(input.traceFile, 'utf8').trim().split(/\r?\n/u);
          for (let index = existingLines.length - 1; index >= 0; index -= 1) {
            const rawLine = existingLines[index];
            if (rawLine === undefined || rawLine.trim().length === 0) {
              continue;
            }
            /** 单行反序列化后的未知 JSON 值 @type {unknown} */
            const parsed = JSON.parse(rawLine);
            if (recordUtils.isPlainObject(parsed) && typeof parsed.seq === 'number' && Number.isFinite(parsed.seq)) {
              current = parsed.seq;
              break;
            }
          }
          if (current === 0 && existingLines[0] !== '') {
            current = existingLines.length;
          }
        } catch {
          current = 0;
        }
      }
    }
    const nextSeq = current + 1;
    this.sessionTraceSeq.set(input.sessionId, nextSeq);
    return nextSeq;
  }

  /**
   * 将结构化 N 层轨迹步骤（含必要时首条 ENTRY 根节点与 7 类精简模板）追加写入 <sessionId>.trace.jsonl。
   * @private
   * @param {{
   *   readonly sessionId: string,
   *   readonly record: import('../types/BusTypes.ts').BusTraceRecord,
   * }} input 合法会话编号与当前总线追踪记录。
   */
  appendStructuredTrace(input) {
    const traceFile = this.getSessionTracePath(input.sessionId);
    if (traceFile.length === 0 || input.record.kind === 'CUSTOM') return;

    const record = input.record;
    const isEmptyLookup =
      record.kind === 'CALL'
      && (record.member === 'get' || record.member === 'getSessionDetail')
      && record.result === undefined;
    if (record.rootEntry !== undefined && !isEmptyLookup && !record.rootEntry.flushedSessions.has(input.sessionId)) {
      record.rootEntry.flushedSessions.add(input.sessionId);
      const fallbackMeta = tracer.ExtractEntryFallbackMeta(record);
      const entryStep = tracer.BuildEntryStep({
        seq: this.allocateTraceSeq({ sessionId: input.sessionId, traceFile }),
        rootEntry: record.rootEntry,
        fallbackMeta,
      });
      fs.appendFileSync(traceFile, `${JSON.stringify(entryStep)}\n`, 'utf8');
    }

    const step = tracer.BuildTraceStep({
      seq: this.allocateTraceSeq({ sessionId: input.sessionId, traceFile }),
      record,
    });
    fs.appendFileSync(traceFile, `${JSON.stringify(step)}\n`, 'utf8');
  }

  /**
   * 按需懒创建 sessions 切片日志目录并返回目标会话切片文件绝对路径。
   * @private
   * @param {string} sessionId 合法会话编号。
   * @returns {string} 切片日志绝对路径（禁用落盘为空串）。
   */
  ensureSessionSliceFile(sessionId) {
    if (this.sessionsLogDirPath.length === 0) return '';

    if (!this.sessionsDirReady) {
      fs.mkdirSync(this.sessionsLogDirPath, { recursive: true });
      this.sessionsDirReady = true;
    }
    return this.getSessionLogPath(sessionId);
  }

  /**
   * 确保单会话首次产生切片日志时，在每日总日志中仅登记一条清晰的 [SESSION] 指针行。
   * @private
   * @param {string} sessionId 合法会话编号。
   */
  announceSessionPointer(sessionId) {
    if (this.announcedSessions.has(sessionId)) return;

    this.announcedSessions.add(sessionId);
    const clock = tracer.FormatClockMs(new Date());                              // 本地毫秒时钟文本
    const relPath = `logs/sessions/${sessionId}.log`;                            // 单会话切片日志相对路径
    const pointerLine = `│ ${clock} [SESSION] ${sessionId} | 新对话已切片记录 -> 详看 ${relPath}`;
    this.bus.WriteDirectLine({ line: pointerLine, targetFile: this.bus.logFilePath });
  }
}
