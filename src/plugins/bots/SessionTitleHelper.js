// @ts-check
/**
 * 积木 AI 会话简短目的标题异步提炼辅助工具（归属 bots 插件目录）：
 * 1. 每轮对话正常收敛（state === 'done'）后，在 bus.runSilent 静默异步上下文中提炼 8~16 字目的标题；
 * 2. 严格跳过手动标题（titleSource === 'manual'）、已归档会话、CLI 一次性通道及未配置供应商，
 *    经 sessions.setTitle({ source: 'auto' }) 落盘并受 Bots 停机 AbortController 控制确保零挂起。
 */

/** 自动提炼纯文本标题的最大保留字符数。 */
const MAX_AUTO_TITLE_CHARS = 24;

/** 提炼标题时附带最近用户与助手文本的最大摘要长度。 */
const TITLE_SNIPPET_CHARS = 350;

/** 轻量标题提炼单次请求的回复 Token 上限（预留思考模型推理消耗，避免 content 被截空）。 */
const TITLE_MAX_TOKENS = 512;

/** 标题提炼专用轻量系统提示词。 */
const TITLE_SYSTEM_PROMPT = [
  '你是对话标题提炼器。请结合最近指令、助手回复与已有标题，提炼一个 8~16 个字的简短目的标题',
  '（准确说明用户想完成什么目标或任务）。只输出纯文本标题本身，不要输出引号、书名号、标点符号、序号或 Markdown。',
].join('');

/**
 * 清洗模型返回的候选标题文本：去除引号、书名号、Markdown/列表前缀与换行，截断至最多 24 字符。
 * 调用方：由本文件 runSessionTitleTask 及自动化测试探针直接调用。
 * @param {string} rawText 模型原始输出或候选标题文本。
 * @returns {string} 清洗后的单行纯文本标题（无效时返回空串）。
 */
export function cleanSessionTitleText(rawText) {
  if (typeof rawText !== 'string') return '';

  const lines = rawText.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const firstLine = lines[0];
  if (firstLine === undefined) return '';

  let cleaned = firstLine.replace(/\s{2,}/gu, ' ').trim();
  cleaned = cleaned.replace(/^(?:\d+[.、]\s*|[-*•]\s+)/u, '').trim();
  for (let pass = 0; pass < 2; pass += 1) {
    cleaned = cleaned.replace(/^["'“”‘’《》「」【】`*#\s]+/gu, '');
    cleaned = cleaned.replace(/["'“”‘’《》「」【】`*。.,，！!？?:：;；\s]+$/gu, '').trim();
  }
  if (cleaned.length <= MAX_AUTO_TITLE_CHARS) return cleaned;

  return cleaned.slice(0, MAX_AUTO_TITLE_CHARS).trim();
}

/**
 * 从会话最近消息与已有标题构造轻量单轮标题提炼提问文本。
 * @param {import('../../types/Types.ts').SessionInstance} session 目标会话实例。
 * @returns {string} 组装好的用户提示词正文。
 */
function buildTitleUserPrompt(session) {
  const parts = [];                                                            // 分段拼接的上下文片段列表
  const rawExisting = session.读取扩展数据('title');
  if (typeof rawExisting === 'string' && rawExisting.trim().length > 0) {
    parts.push(`当前已有标题：${rawExisting.trim()}`);
  }
  let lastUserText = '';                                                       // 最近一条用户提问正文
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const msg = session.messages[index];
    if (msg !== undefined && msg.role === 'user' && msg.text.trim().length > 0) {
      lastUserText = msg.text.trim().slice(0, TITLE_SNIPPET_CHARS);
      break;
    }
  }
  if (lastUserText.length > 0) {
    parts.push(`最近用户提问：${lastUserText}`);
  }
  const replySnippet = session.row.reply.trim().slice(0, TITLE_SNIPPET_CHARS);
  if (replySnippet.length > 0) {
    parts.push(`本轮回复摘要：${replySnippet}`);
  }
  return parts.join('\n');
}

/** 不支持直接走 HTTP 轻量单轮总结的非直连模型协议集合。 */
const NON_DIRECT_TITLE_APIS = new Set(['external-relay', 'agy-cli']);

/**
 * 解析可用于本轮异步标题提炼的实际轻量直连模型标识：
 * 1. 优先复用会话自身模型（前提是已配置且非 external-relay / agy-cli 外置协议）；
 * 2. 若为外置中继或无头 CLI 会话，则自动回退选用 config.yaml 中首个可用直连轻量模型（优先含 flash / mini）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly sessionModel: string,
 * }} input 总线门面与当前会话绑定的模型标识。
 * @returns {string} 可直接调用 model.completeSimple 的完整模型标识；无可用模型时返回空串。
 */
function resolveTitleSummaryModel(input) {
  const ownModel = input.sessionModel.trim();
  if (ownModel.length > 0) {
    const resolved = input.bus.CallFn({
      from: 'bots', plugin: 'resources', fn: 'resolveModel', args: [ownModel],
      reason: '自动提炼会话标题前确认模型已在 providers 中配置',
    });
    if (resolved !== undefined && !NON_DIRECT_TITLE_APIS.has(resolved.provider.api)) {
      return ownModel;
    }
  }

  const config = input.bus.ReadVal({
    from: 'bots', plugin: 'resources', key: 'config',
    reason: '外置中继会话自动提炼标题时查找默认可用轻量模型',
  });
  let firstDirectModel = '';                                                   // 首个可用直连模型兜底
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (NON_DIRECT_TITLE_APIS.has(provider.api)) {
      continue;
    }
    for (const modelItem of provider.models) {
      const cleanId = modelItem.trim();
      if (cleanId.length === 0) {
        continue;
      }
      const fullId = `${providerId}/${cleanId}`;
      if (firstDirectModel.length === 0) {
        firstDirectModel = fullId;
      }
      const lower = cleanId.toLowerCase();
      if (lower.includes('flash') || lower.includes('mini')) {
        return fullId;
      }
    }
  }
  return firstDirectModel;
}

/**
 * 判断指定会话当前是否满足异步自动提炼目的标题全部前置条件，并返回实际使用的提炼模型。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 *   readonly signal: AbortSignal,
 *   readonly isDisposed: () => boolean,
 * }} input 总线门面、会话实例、停机中止信号与卸载状态谓词。
 * @returns {string} 满足条件时返回目标提炼模型标识，否则返回空串。
 */
function resolveSessionTitleTargetModel(input) {
  if (input.isDisposed() || input.signal.aborted) return '';

  const session = input.session;
  if (session.row.state !== 'done') return '';
  if (session.row.reply.trim().length === 0) return '';
  if (session.row.archived === true || session.读取扩展数据('archived') === true) return '';
  if (session.读取扩展数据('titleSource') === 'manual') return '';
  if (session.读取扩展数据('channel') === 'cli') return '';

  const modelName = session.row.model.trim();
  if (modelName.length === 0) return '';

  const runnerOnline = input.bus.CallFn({
    from: 'bots', plugin: 'resources', fn: 'isPluginOnline', args: ['model-runner'],
    reason: '自动提炼会话标题前检查 model-runner 是否在线',
  });
  if (!runnerOnline) return '';

  return resolveTitleSummaryModel({ bus: input.bus, sessionModel: modelName });
}

/**
 * 执行一次异步轻量标题提炼并调用 sessions.setTitle({ source: 'auto' }) 静默落盘。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 *   readonly summaryModel: string,
 *   readonly userPrompt: string,
 *   readonly signal: AbortSignal,
 *   readonly isDisposed: () => boolean,
 * }} input 总线、会话、目标提炼模型、提问文本、停机信号与卸载状态谓词。
 * @returns {Promise<void>} 静默完成承诺。
 */
async function runSessionTitleTask(input) {
  const session = input.session;
  const rawTitle = await input.bus.CallFn({
    from: 'bots',
    plugin: 'model',
    fn: 'completeSimple',
    args: [
      {
        model: input.summaryModel,
        systemPrompt: TITLE_SYSTEM_PROMPT,
        userPrompt: input.userPrompt,
        maxTokens: TITLE_MAX_TOKENS,
        signal: input.signal,
      },
    ],
    reason: '对话完成后调用轻量模型单轮提炼会话目的标题',
  });
  if (input.isDisposed() || input.signal.aborted) return;
  if (session.读取扩展数据('titleSource') === 'manual') return;
  if (session.row.archived === true || session.读取扩展数据('archived') === true) return;

  const cleaned = cleanSessionTitleText(rawTitle);
  if (cleaned.length === 0) return;

  await input.bus.CallFn({
    from: 'bots',
    plugin: 'sessions',
    fn: 'setTitle',
    args: [{ sessionId: session.row.id, title: cleaned, source: 'auto' }],
    reason: '持久化并缓存每轮异步提炼的简短会话目的标题',
  });
}

/**
 * 响应 session/change 事件：若满足条件，在 bus.runSilent 静默上下文触发后台标题提炼。
 * 调用方：由 src/plugins/bots/Index.js 的 Bots 构造期挂载监听调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 *   readonly signal: AbortSignal,
 *   readonly isDisposed: () => boolean,
 * }} input 总线、变更后的会话实例、停机中止信号与卸载状态谓词。
 */
export function scheduleSessionTitleUpdate(input) {
  const summaryModel = resolveSessionTitleTargetModel(input);
  if (summaryModel.length === 0) return;

  const userPrompt = buildTitleUserPrompt(input.session);
  if (userPrompt.trim().length === 0) return;

  input.bus.RunSilent(() => {
    void runSessionTitleTask({
      bus: input.bus,
      session: input.session,
      summaryModel,
      userPrompt,
      signal: input.signal,
      isDisposed: input.isDisposed,
    }).catch(() => {
      // 标题提炼属于静默后台增强，任何网络、限流或停机取消错误绝不外抛影响主对话。
    });
  });
}
