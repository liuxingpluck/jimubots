// @ts-check
/**
 * 积木 AI 会话人类可读审计 Markdown 文档落盘与读取器（归属 bots 插件目录）：
 * 1. 核心职责：在 session/before-model 与 session/change 时按会话串行写盘：
 *    主文档 `<dataDir>/logs/sessions/<YYYY-MM-DD>/<botId>_<sessionId>.md`、
 *    每步合并提示词 `<dataDir>/logs/sessions/<YYYY-MM-DD>/prompts/<sessionId>_step<N>.system.md`（相同正文复用链接）
 *    以及超 3000 字符工具输出 `<dataDir>/logs/sessions/<YYYY-MM-DD>/prompts/<sessionId>_tool_<callId>.txt`；
 * 2. 读取与历史回溯：提供 getReadableDoc 供 GET /api/sessions/:id/readable-md 直接返回磁盘文件或动态渲染；
 * 3. 安全边界：严格校验 botId/sessionId 并以 PathGuard.严格位于目录内拦截目录穿越。
 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as diskHelper from './SessionDocDiskHelper.js';
import * as sessionDocRender from './SessionDocRender.js';

/**
 * 会话人类可读审计 Markdown 文档托管器（在 Bots 插件内实例化并随卸载优雅刷盘）。
 * 调用方：由 src/plugins/bots/Index.js 在 injectBotPrompt、session/change 与 getReadableSessionDoc 调用。
 */
export class SessionReadableDocManager {
  /**
   * 构造可读审计文档托管器。
   * @param {{ readonly logsRootDir: string }} deps 日志根目录（`<dataDir>/logs`）。
   */
  constructor(deps) {
    /**
     * `<dataDir>/logs/sessions` 磁盘根目录绝对路径。
     * @private
     * @readonly
     * @type {string}
     */
    this.sessionsRootDir = path.resolve(deps.logsRootDir, 'sessions');
    /**
     * 按会话 ID 维护的串行写盘 Promise 链尾映射。
     * @private
     * @readonly
     * @type {Map<string, Promise<void>>}
     */
    this.writeTails = new Map();
    /**
     * 按会话 ID 缓存的步骤系统提示词历史、可见工具与超长工具外部文件映射。
     * @private
     * @readonly
     * @type {Map<string, import('./SessionDocDiskHelper.js').SessionDocTrackState>}
     */
    this.docStates = new Map();
    /**
     * 已停机拒绝新写盘标记。
     * @private
     * @type {boolean}
     */
    this.closed = false;
  }

  //==========================================================
  //  1. 关口一与状态迁移记录入口（异步按会话串行写盘）
  //==========================================================

  /**
   * 在关口一（session/before-model）记录本步真实注入的系统提示词、工具清单与最新消息轨迹并串行写盘。
   * @param {import('../../types/Types.ts').ChatRequest} request 对话请求载荷。
   */
  recordBeforeModel(request) {
    if (this.closed) return;

    const meta = diskHelper.snapshotSessionMeta(request.session);
    if (!this.isSafeTarget(meta)) return;

    /** 本步各非空系统提示词段文本列表 @type {string[]} */
    const cleanSystem = [];
    for (const part of request.system) {
      if (typeof part === 'string' && part.trim().length > 0) {
        cleanSystem.push(part.trim());
      }
    }
    const combinedPrompt = recordUtils.scrubSecretText({ text: cleanSystem.join('\n\n') });
    /** 本步结构化提示词分段记录 @type {import('../../types/Types.ts').PromptSegmentRecord[]} */
    let segments = [];
    if (request.promptTrace !== undefined) {
      segments = [...request.promptTrace.segments];
    }
    const visibleTools = request.tools.map((tool) => tool.name);
    const messagesCopy = request.messages.map((msg) => ({ ...msg }));

    this.enqueueSessionWrite({
      sessionId: meta.sessionId,
      taskFn: () => this.writeBeforeModelDoc({
        meta,
        combinedPrompt,
        segments,
        visibleTools,
        messages: messagesCopy,
      }),
    });
  }

  /**
   * 在 session/change 状态迁移时更新主 `.md` 文档的最新状态、步数与全部消息轨迹。
   * @param {import('../../types/Types.ts').SessionInstance} session 内存会话实例。
   */
  recordSessionChange(session) {
    if (this.closed) return;

    const meta = diskHelper.snapshotSessionMeta(session);
    if (!this.isSafeTarget(meta)) return;

    const messagesCopy = session.messages.map((msg) => ({ ...msg }));
    this.enqueueSessionWrite({
      sessionId: meta.sessionId,
      taskFn: () => this.writeStateChangeDoc({ meta, messages: messagesCopy }),
    });
  }

  //==========================================================
  //  2. 读取已有审计文档或动态渲染历史会话兜底视图
  //==========================================================

  /**
   * 读取或动态渲染指定会话的可读审计 Markdown 与分步系统提示词快照清单。
   * @param {{
   *   readonly sessionId: string,
   *   readonly detail?: import('../../types/Types.ts').StoredSessionDetail,
   *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
   * }} input 会话 ID、可选持久化详情与可选内存会话。
   * @returns {Promise<import('../../types/Types.ts').SessionReadableDocResult | undefined>} 审计文档结果或 undefined。
   */
  async getReadableDoc(input) {
    if (!recordUtils.SAFE_SESSION_ID_RE.test(input.sessionId)) return undefined;

    await this.flushSession(input.sessionId);

    const hasStoreOrMem = input.detail !== undefined || input.memSession !== undefined;
    let dayText = sessionDocRender.resolveSessionDayText({ sessionId: input.sessionId });
    let botId = 'default';
    if (input.detail !== undefined && input.detail.botId.length > 0) {
      botId = input.detail.botId;
    }
    if (input.memSession !== undefined) {
      botId = recordUtils.readNonEmptyText({ value: input.memSession.读取扩展数据('botId'), fallback: botId });
    }

    let dayDir = path.join(this.sessionsRootDir, dayText);
    let existingFileName = diskHelper.findExistingMarkdownFileName({ dayDir, botId, sessionId: input.sessionId });
    if (existingFileName === undefined && !recordUtils.ID20_RE.test(input.sessionId)) {
      const hitAcross = diskHelper.searchSessionDocAcrossDays({
        sessionsRootDir: this.sessionsRootDir,
        sessionId: input.sessionId,
      });
      if (hitAcross !== undefined) {
        dayText = hitAcross.dayText;
        dayDir = path.join(this.sessionsRootDir, dayText);
        existingFileName = hitAcross.fileName;
      }
    }
    if (!hasStoreOrMem && existingFileName === undefined) return undefined;

    const promptsDir = path.join(dayDir, 'prompts');
    const promptSnapshots = await diskHelper.loadDiskPromptSnapshots({
      promptsDir,
      sessionId: input.sessionId,
      dayText,
    });
    if (existingFileName !== undefined) {
      const targetPath = path.join(dayDir, existingFileName);
      if (pathGuard.严格位于目录内({ rootPath: this.sessionsRootDir, targetPath, allowRoot: false })) {
        const markdown = await fsp.readFile(targetPath, 'utf8');
        return {
          ok: true,
          sessionId: input.sessionId,
          relPath: `logs/sessions/${dayText}/${existingFileName}`,
          markdown,
          promptSnapshots,
        };
      }
    }

    let safeBotId = botId;
    if (!sessionDocRender.SAFE_BOT_ID_RE.test(safeBotId)) {
      safeBotId = 'default';
    }
    const fallbackData = diskHelper.buildFallbackMetaAndMessages(input);
    const stepPrompts = promptSnapshots.map((snap) => ({
      step: snap.step,
      promptRelPath: `./prompts/${path.posix.basename(snap.relPath)}`,
      totalChars: snap.charCount,
      segments: [],
    }));
    const existingToolFiles = diskHelper.scanExistingToolFiles({ promptsDir, sessionId: input.sessionId });
    const markdown = sessionDocRender.renderSessionAuditMarkdown({
      meta: fallbackData.meta,
      stepPrompts,
      visibleTools: undefined,
      messages: fallbackData.messages,
      externalToolFiles: existingToolFiles,
      isFallback: true,
    });
    return {
      ok: true,
      sessionId: input.sessionId,
      relPath: `logs/sessions/${dayText}/${safeBotId}_${input.sessionId}.md`,
      markdown,
      promptSnapshots,
    };
  }

  /**
   * 停机前等待全部挂起的审计文档写入落盘完成。
   * @returns {Promise<void>} 全部写入完成承诺。
   */
  async close() {
    this.closed = true;
    while (this.writeTails.size > 0) {
      await Promise.allSettled([...this.writeTails.values()]);
    }
  }

  //==========================================================
  //  3. 内部文件落盘与按会话串行写队列
  //==========================================================

  /**
   * 校验目标 botId 与 sessionId 是否安全且解析路径未逃逸出日志根目录。
   * @private
   * @param {{ readonly botId: string, readonly sessionId: string }} meta 元信息标识。
   * @returns {boolean} 安全返回 true。
   */
  isSafeTarget(meta) {
    if (!sessionDocRender.SAFE_BOT_ID_RE.test(meta.botId)) return false;
    if (!recordUtils.SAFE_SESSION_ID_RE.test(meta.sessionId)) return false;

    const dayText = sessionDocRender.resolveSessionDayText({ sessionId: meta.sessionId });
    const docPath = path.resolve(this.sessionsRootDir, dayText, `${meta.botId}_${meta.sessionId}.md`);
    return pathGuard.严格位于目录内({ rootPath: this.sessionsRootDir, targetPath: docPath, allowRoot: false });
  }

  /**
   * 执行关口一写入：按步数去重落盘 system.md 并更新主 `.md` 审计文档。
   * @private
   * @param {{
   *   readonly meta: ReturnType<typeof diskHelper.snapshotSessionMeta>,
   *   readonly combinedPrompt: string,
   *   readonly segments: readonly import('../../types/Types.ts').PromptSegmentRecord[],
   *   readonly visibleTools: readonly string[],
   *   readonly messages: readonly import('../../types/Types.ts').SessionMessage[],
   * }} input 关口一采集到的不可变快照。
   */
  async writeBeforeModelDoc(input) {
    const dayText = sessionDocRender.resolveSessionDayText({ sessionId: input.meta.sessionId });
    const dayDir = path.join(this.sessionsRootDir, dayText);
    const promptsDir = path.join(dayDir, 'prompts');
    await fsp.mkdir(promptsDir, { recursive: true });

    const state = await diskHelper.ensureSessionDocState({
      docStates: this.docStates,
      sessionId: input.meta.sessionId,
      promptsDir,
      dayText,
    });
    state.visibleTools = input.visibleTools;

    let stepNum = input.meta.steps;
    if (stepNum <= 0) {
      stepNum = state.steps.length + 1;
    }
    const existingStepIdx = state.steps.findIndex((item) => item.step === stepNum);
    let promptRelPath = state.lastPromptRelPath;
    /** 复用前一步系统提示词链接时的前一步编号 @type {number | undefined} */
    let reusedFromStep;

    const isSameAsPrev = state.lastPromptStep > 0 && state.lastPromptText === input.combinedPrompt;
    if (isSameAsPrev) {
      reusedFromStep = state.lastPromptStep;
    }
    if (!isSameAsPrev) {
      const snapName = `${input.meta.sessionId}_step${String(stepNum)}.system.md`;
      const snapPath = path.join(promptsDir, snapName);
      if (pathGuard.严格位于目录内({ rootPath: promptsDir, targetPath: snapPath, allowRoot: false })) {
        await fsp.writeFile(snapPath, input.combinedPrompt, 'utf8');
        promptRelPath = `./prompts/${snapName}`;
        state.lastPromptText = input.combinedPrompt;
        state.lastPromptRelPath = promptRelPath;
        state.lastPromptStep = stepNum;
      }
    }

    const stepRecord = {
      step: stepNum,
      promptRelPath,
      totalChars: input.combinedPrompt.length,
      reusedFromStep,
      segments: input.segments,
    };
    if (existingStepIdx >= 0) {
      state.steps[existingStepIdx] = stepRecord;
    }
    if (existingStepIdx < 0) {
      state.steps.push(stepRecord);
      state.steps.sort((a, b) => a.step - b.step);
    }

    await this.writeMainDocWithTools({ meta: input.meta, promptsDir, messages: input.messages, dayDir, state });
  }

  /**
   * 执行状态变化写入：落盘新增超长工具结果并刷新主 `.md` 审计文档。
   * @private
   * @param {{
   *   readonly meta: ReturnType<typeof diskHelper.snapshotSessionMeta>,
   *   readonly messages: readonly import('../../types/Types.ts').SessionMessage[],
   * }} input 会话状态变化时的不可变快照。
   */
  async writeStateChangeDoc(input) {
    const dayText = sessionDocRender.resolveSessionDayText({ sessionId: input.meta.sessionId });
    const dayDir = path.join(this.sessionsRootDir, dayText);
    const promptsDir = path.join(dayDir, 'prompts');
    await fsp.mkdir(promptsDir, { recursive: true });

    const state = await diskHelper.ensureSessionDocState({
      docStates: this.docStates,
      sessionId: input.meta.sessionId,
      promptsDir,
      dayText,
    });
    await this.writeMainDocWithTools({ meta: input.meta, promptsDir, messages: input.messages, dayDir, state });
  }

  /**
   * 外置超长工具输出并写出最新主审计 Markdown 文件。
   * @private
   * @param {{
   *   readonly meta: ReturnType<typeof diskHelper.snapshotSessionMeta>,
   *   readonly promptsDir: string,
   *   readonly messages: readonly import('../../types/Types.ts').SessionMessage[],
   *   readonly dayDir: string,
   *   readonly state: import('./SessionDocDiskHelper.js').SessionDocTrackState,
   * }} input 渲染写盘所需元数据、目录、消息与状态。
   */
  async writeMainDocWithTools(input) {
    await diskHelper.persistLongToolResults({
      sessionId: input.meta.sessionId,
      promptsDir: input.promptsDir,
      messages: input.messages,
      state: input.state,
    });
    const mainPath = path.join(input.dayDir, `${input.meta.botId}_${input.meta.sessionId}.md`);
    if (!pathGuard.严格位于目录内({ rootPath: this.sessionsRootDir, targetPath: mainPath, allowRoot: false })) {
      return;
    }

    const markdown = sessionDocRender.renderSessionAuditMarkdown({
      meta: input.meta,
      stepPrompts: input.state.steps,
      visibleTools: input.state.visibleTools,
      messages: input.messages,
      externalToolFiles: input.state.writtenToolFiles,
      isFallback: false,
    });
    await fsp.writeFile(mainPath, markdown, 'utf8');
  }

  /**
   * 按会话 ID 串行排队落盘任务，防止异步乱序覆盖。
   * @private
   * @param {{ readonly sessionId: string, readonly taskFn: () => Promise<void> }} input 会话 ID 与异步写任务。
   */
  enqueueSessionWrite(input) {
    let prev = this.writeTails.get(input.sessionId);
    if (prev === undefined) {
      prev = Promise.resolve();
    }
    const next = prev
      .then(() => input.taskFn())
      .catch((/** 写入失败错误对象 @type {unknown} */ err) => {
        console.error(`[bots/readable-doc] 写入失败（${input.sessionId}）：${recordUtils.getErrorMessage(err)}`);
      });
    this.writeTails.set(input.sessionId, next);
    void next.finally(() => {
      if (this.writeTails.get(input.sessionId) === next) {
        this.writeTails.delete(input.sessionId);
      }
    });
  }

  /**
   * 等待指定会话当前排队的落盘任务完成，消除写后读竞态。
   * @private
   * @param {string} sessionId 目标会话 ID。
   */
  async flushSession(sessionId) {
    const tail = this.writeTails.get(sessionId);
    if (tail !== undefined) {
      await tail;
    }
  }
}
