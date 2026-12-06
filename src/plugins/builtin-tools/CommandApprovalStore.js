// @ts-check
/**
 * 积木 AI 内置 CLI/Bash 命令审核卡片挂起状态机（归属 plugins/builtin-tools 插件目录）：
 * 1. 核心职责：管理「审核确认模式」下等待用户拍板的命令请求队列、超时/中止清理与会话级「自动放行」覆盖；
 * 2. 联动提醒：每次创建新待审核命令卡片时异步触发桌面壳任务栏闪烁（ShellAttentionHelper）；
 * 3. 核心导出：CommandApprovalStore（由 BuiltinTools 实例化并通过 Bus 暴露 listPendingApprovals / decideApproval）。
 */
import * as recordUtils from '../../utils/RecordUtils.js';
import * as shellAttention from './ShellAttentionHelper.js';

/** 单条命令审核卡片等待用户拍板的最长超时毫秒数（10 分钟后自动按拒绝收口，防会话永挂）。 */
const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1_000;

/**
 * 内置工具 CLI 命令审核卡片内存存储与唤醒调度器。
 * 调用方：由 src/plugins/builtin-tools/Index.js 实例化，供 CommandToolOp 与 ApprovalRoutes 共用。
 */
export class CommandApprovalStore {
  /**
   * 构造命令审核状态机。
   * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 强类型总线门面依赖。
   */
  constructor(deps) {
    /**
     * 强类型总线门面实例。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = deps.bus;
    /**
     * 当前挂起等待拍板的审核记录表（approvalId -> 记录与唤醒回调）。
     * @private
     * @readonly
     * @type {Map<string, {
     *   readonly item: import('../../types/Types.ts').ToolApprovalItem,
     *   readonly settle: (decision: import('../../types/Types.ts').ToolApprovalDecisionResult) => void,
     * }>}
     */
    this.pending = new Map();
    /**
     * 运行中已被用户点击「本会话自动放行」的 20 位会话 ID 集合。
     * @private
     * @readonly
     * @type {Set<string>}
     */
    this.autoApprovedSessions = new Set();
  }

  /**
   * 判断指定会话是否已切换为本会话自动放行模式。
   * @param {string} sessionId 目标 20 位会话编号。
   * @returns {boolean} 已自动放行返回 true。
   */
  isSessionAutoApproved(sessionId) {
    return this.autoApprovedSessions.has(sessionId);
  }

  /**
   * 登记一条新的 CLI 命令审核卡片，触发桌面任务栏闪烁，并挂起等待用户点击允许或拒绝。
   * @param {{
   *   readonly sessionId: string,
   *   readonly botId: string,
   *   readonly toolName: string,
   *   readonly command: string,
   *   readonly cwd: string,
   *   readonly reason: string,
   *   readonly signal: AbortSignal,
   *   readonly timeoutMs?: number,
   * }} input 待审核命令上下文与会话中止信号。
   * @returns {Promise<import('../../types/Types.ts').ToolApprovalDecisionResult>} 用户的裁决结果。
   */
  requestApproval(input) {
    if (input.signal.aborted) {
      return Promise.resolve({ approved: false, decision: 'deny', note: '会话已中止' });
    }
    if (this.autoApprovedSessions.has(input.sessionId)) {
      return Promise.resolve({ approved: true, decision: 'approve_all', note: '本会话已开启自动放行' });
    }

    const id = recordUtils.generateId20();                                     // 20 位时间有序审核卡片 ID
    /** 对外只读展示的待审核卡片快照 @type {import('../../types/Types.ts').ToolApprovalItem} */
    const item = {
      id,
      sessionId: input.sessionId,
      botId: input.botId,
      toolName: input.toolName,
      command: input.command,
      cwd: input.cwd,
      reason: input.reason,
      status: 'pending',
      createdAt: Date.now(),
    };
    let waitMs = DEFAULT_APPROVAL_TIMEOUT_MS;                                  // 本次审核卡片超时上限
    if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
      waitMs = Math.floor(input.timeoutMs);
    }

    // 异步触发桌面壳任务栏闪烁提醒，提醒用户有命令需要审核。
    void shellAttention.触发桌面任务栏闪烁({ bus: this.bus, fromModule: 'builtin-tools' });

    return new Promise((resolve) => {
      let settled = false;                                                     // 幂等防重入收口标记
      /** 超时自动拒绝定时器句柄 @type {ReturnType<typeof setTimeout> | undefined} */
      let timerId;

      /**
       * 统一收口并清理定时器、中止监听与 pending 映射表。
       * @param {import('../../types/Types.ts').ToolApprovalDecisionResult} outcome 最终裁决结果。
       */
      const settle = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timerId);
        input.signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        resolve(outcome);
      };

      const onAbort = () => {
        settle({ approved: false, decision: 'deny', note: '会话已停止，取消命令审核' });
      };

      this.pending.set(id, { item, settle });
      input.signal.addEventListener('abort', onAbort, { once: true });
      timerId = setTimeout(() => {
        settle({ approved: false, decision: 'deny', note: '等待用户审核超时，已自动取消执行' });
      }, waitMs);
    });
  }

  /**
   * 列出当前仍在等待用户拍板的全部 CLI 审核卡片（支持按 botId / sessionId 过滤）。
   * @param {import('../../types/Types.ts').ListPendingApprovalsInput | undefined} query 可选过滤条件。
   * @returns {import('../../types/Types.ts').ToolApprovalItem[]} 待审核卡片只读数组副本。
   */
  listPending(query) {
    const filterBotId = recordUtils.readOptionalText({ record: recordUtils.toPlainObject(query), key: 'botId' });
    const filterSessionId = recordUtils.readOptionalText({
      record: recordUtils.toPlainObject(query),
      key: 'sessionId',
    });
    /** 过滤后的待审核卡片列表 @type {import('../../types/Types.ts').ToolApprovalItem[]} */
    const out = [];
    for (const entry of this.pending.values()) {
      if (filterBotId !== undefined && entry.item.botId !== filterBotId) continue;
      if (filterSessionId !== undefined && entry.item.sessionId !== filterSessionId) continue;
      out.push({ ...entry.item });
    }
    return out;
  }

  /**
   * 接收前端审核卡片点击结果（允许 / 本会话自动放行 / 拒绝），立即唤醒挂起的命令工具调用。
   * @param {import('../../types/Types.ts').DecideApprovalInput} input 卡片 ID、裁决与可选备注。
   * @returns {import('../../types/Types.ts').DecideApprovalResponse} 处理回执。
   */
  decide(input) {
    const cleanId = input.id.trim();                                           // 规范化目标审核卡片 ID
    const entry = this.pending.get(cleanId);                                   // 挂起中的审核记录句柄
    if (entry === undefined) {
      return { ok: false, found: false, id: cleanId, decision: input.decision };
    }
    const cleanNote = recordUtils.readNonEmptyText({ value: input.note });
    if (input.decision === 'approve_all') {
      this.autoApprovedSessions.add(entry.item.sessionId);
      entry.settle({ approved: true, decision: 'approve_all', note: cleanNote });
      return { ok: true, found: true, id: cleanId, decision: 'approve_all', sessionId: entry.item.sessionId };
    }
    if (input.decision === 'approve') {
      entry.settle({ approved: true, decision: 'approve', note: cleanNote });
      return { ok: true, found: true, id: cleanId, decision: 'approve', sessionId: entry.item.sessionId };
    }
    entry.settle({ approved: false, decision: 'deny', note: cleanNote });
    return { ok: true, found: true, id: cleanId, decision: 'deny', sessionId: entry.item.sessionId };
  }

  /**
   * 停机卸载时拒绝并清空全部尚未拍板的审核卡片，防止悬空 Promise 阻塞进程退出。
   */
  disposeAll() {
    const entries = [...this.pending.values()];
    this.pending.clear();
    this.autoApprovedSessions.clear();
    for (const entry of entries) {
      entry.settle({ approved: false, decision: 'deny', note: '服务正在停机，已取消待审核命令' });
    }
  }
}
