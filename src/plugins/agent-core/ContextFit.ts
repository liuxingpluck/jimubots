/**
 * 上下文组装、稳定前缀 MD5 缓存去重与压缩重锚核心模块（Cordis Service: contextFit，归属 agent-core 插件）：
 * 1. 按工具名固定排序 + 仅精确到天日期放稳定前缀，精确时间戳/动态任务/记忆召回强制放尾部，最大化 KV Cache 命中；
 * 2. 计算 12 位 MD5 指纹存入 `sessionMeta.promptFingerprints`，区分首次注入/MD5跳过/变更增量Diff/召回追加并上报 `trace/record`；
 * 3. `estimateTokens` 按固定 1500 Token 计图，彻底消除 base64 截图引发的误裁剪；
 * 4. `fitAndCompactionPlan` 达阈值生成安全截短压缩输入并强制清空 `injectedTailDigests` 标记重锚，封死压缩后失忆坑；
 * 5. 在 `session/before-model` 自动执行工具排序、轻量裁剪护栏，并向 `trace` 记录 `tokensBefore -> tokensAfter` 与 `md5Hit`。
 */
import * as crypto from 'node:crypto';
import * as cordis from 'cordis';
import type { ChatRequest, SessionMeta } from '../../Sessions.ts';
import type { ToolSummary } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import type { TraceRecordPayload } from '../trace/index.ts';

declare module 'cordis' {
  interface Context {
    contextFit: ContextFitService;  /** 提示词缓存拼装与上下文压缩裁剪服务 */
  }
}

declare module '../../utils/SessionHelpers.ts' {
  interface SessionMeta {
    promptFingerprints?: PromptFingerprintsState;    /** 稳定前缀与各段 12 位 MD5 指纹状态 */
    injectedTailDigests?: string[];                  /** 本会话已注入尾部动态块的 12 位 MD5 列表 */
    needsReanchor?: boolean;                         /** 触发压缩或裁剪后强制重锚基因与任务锁标志 */
  }
}

/** 每张图片按固定 1500 Token 估算（严禁把 base64 文本长度当 Token 误裁历史）。 */
export const IMAGE_TOKENS = 1500;

/** 默认触发上下文摘要压缩的窗口比例（80%）。 */
export const DEFAULT_COMPACTION_RATIO = 0.8;

/** 默认触发请求前轻量裁剪护栏的窗口比例（90%）。 */
export const DEFAULT_FIT_RATIO = 0.9;

/** 默认压缩与裁剪时保留的最近消息或对话段数量。 */
export const DEFAULT_KEEP_RECENT = 6;

/** 未显式登记模型上下文窗口时的默认安全兜底窗口大小。 */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/** 交给摘要小会话的对话输入占登记上下文窗口的最大比例（50%）。 */
const COMPACTION_INPUT_SHARE = 0.5;

/** 单条工具结果送入压缩输入时的最大保留字符数。 */
const COMPACTION_TOOL_TEXT_MAX = 2000;

/** 压缩输入单块文本截短时的保底最小字符数。 */
const COMPACTION_TEXT_MIN = 200;

/** 12 位 MD5 指纹截取长度。 */
const MD5_FINGERPRINT_LEN = 12;

/** 识别行内 data:image base64 图片串的正则。 */
const DATA_IMAGE_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,/iu;

/** 提示词分段指纹比对状态枚举。 */
export type PromptSegmentStatus =
  | 'first_inject'
  | 'md5_hit_skip'
  | 'content_changed_delta'
  | 'recall_append';

/** 持久化在 `sessionMeta.promptFingerprints` 中的各段 12 位 MD5 指纹与冻结前缀基线。 */
export interface PromptFingerprintsState {
  harnessBase?: string;          /** DeepSeek Harness 基础身份提示词 12 位 MD5 指纹 */
  soul?: string;                 /** SOUL.md 12 位 MD5 指纹 */
  user?: string;                 /** USER.md 12 位 MD5 指纹 */
  skills?: string;               /** 技能索引目录 12 位 MD5 指纹 */
  tools?: string;                /** 按名排序后工具定义的 12 位 MD5 指纹 */
  dateDay?: string;              /** 稳定前缀中仅精确到天的日期（YYYY-MM-DD） */
  frozenPrefix?: string;         /** 首轮冻结的稳定系统前缀原文 */
  frozenPrefixMd5?: string;      /** 冻结稳定前缀整体 12 位 MD5 指纹 */
  beforeModelTools?: string;     /** before-model 阶段工具清单 12 位 MD5 指纹 */
  beforeModelSystem?: string;    /** before-model 阶段初始系统文本 12 位 MD5 指纹 */
}

/** 强制落于对话尾部的动态上下文块定义（精确时间戳 / 动态任务 / 记忆召回）。 */
export interface DynamicTailBlock {
  readonly id?: string;                                          /** 可选块标识（省略时按 source 命名） */
  readonly source: string;                                       /** 来源名称（如 task / memory.search / timestamp） */
  readonly content: string;                                      /** 动态尾部正文 */
  readonly kind?: 'timestamp' | 'task' | 'recall' | 'custom';    /** 动态块分类（默认 recall） */
}

/** 尾部实际输出的增量注入块（包含基因变更 Diff 与新增动态召回）。 */
export interface TailInjectionBlock {
  readonly key: string;                                           /** 段落标识键 */
  readonly source: string;                                        /** 来源名称 */
  readonly status: 'content_changed_delta' | 'recall_append';     /** 尾部注入触发状态 */
  readonly md5: string;                                           /** 12 位 MD5 内容指纹 */
  readonly content: string;                                       /** 包裹后的注入文本（变更段带 <context-delta>） */
}

/** 单段提示词组装追踪记录（供右侧上下文轨迹面板渲染徽章与体积）。 */
export interface PromptSectionTrace {
  readonly key: string;                     /** 段落标识键 */
  readonly zone: 'prefix' | 'tail';         /** 所属区域（稳定前缀区 / 尾部增量区） */
  readonly source: string;                  /** 来源名称 */
  readonly md5: string;                     /** 12 位 MD5 指纹 */
  readonly status: PromptSegmentStatus;     /** 命中与注入状态 */
  readonly bytes: number;                   /** UTF-8 字节数 */
  readonly estimatedTokens: number;         /** 估算 Token 数 */
}

/** `assemblePrompt` 单对象入参（`#783`）。 */
export interface AssemblePromptInput {
  readonly sessionMeta: SessionMeta;                                        /** 会话扩展元数据（原地读写指纹与重锚标记） */
  readonly harnessBasePrompt?: string;                                      /** 可选置顶的 DeepSeek Harness 基础身份提示词 */
  readonly soulText?: string;                                               /** 机器人 SOUL.md 基因提示词 */
  readonly userText?: string;                                               /** 全局或用户偏好 USER.md 提示词 */
  readonly skillCatalog?: string | readonly string[];                       /** 技能极简索引目录文本或条目数组 */
  readonly tools?: readonly ToolSummary[];                                  /** 本轮可用工具列表（将按工具名固定排序） */
  readonly dynamicTailBlocks?: ReadonlyArray<DynamicTailBlock | string>;    /** 精确时间戳/动态任务/记忆召回块（强制放尾部） */
  readonly dateDay?: string;                                                /** 可选覆盖天级日期（YYYY-MM-DD，默认当天） */
  readonly sessionId?: string;                                              /** 可选关联会话 ID（服务调用时用于发 trace/record） */
}

/** `assemblePrompt` 输出结果。 */
export interface AssemblePromptResult {
  readonly systemPrefix: string;                            /** 第 1 轮冻结且第 2~N 轮保持字节不变的稳定系统前缀 */
  readonly prefixMd5: string;                               /** 稳定系统前缀整体 12 位 MD5 指纹 */
  readonly sortedTools: readonly ToolSummary[];             /** 按名称固定升序排列的工具定义列表 */
  readonly tailBlocks: readonly TailInjectionBlock[];       /** 本轮应追加到对话尾部的增量块列表 */
  readonly tailText: string;                                /** 合并后的尾部增量文本（无增量为空串） */
  readonly sectionTraces: readonly PromptSectionTrace[];    /** 各段指纹比对状态与体积统计明细 */
  readonly md5Hit: boolean;                                 /** 稳定前缀是否完全命中缓存（无冷启动且无基因 Diff） */
  readonly cacheHitRatio: number;                           /** 本轮所有分段中命中 md5_hit_skip 的比例（0~1） */
}

/** 兼容 JimuBots SessionMessage 与 pi-ai 多模态消息的内容块结构。 */
export interface ContextContentBlock {
  readonly type: string;         /** 内容块类型（text / image / thinking / toolCall 等） */
  readonly text?: string;        /** 文本正文 */
  readonly thinking?: string;    /** 思考正文 */
  readonly data?: string;        /** 图片 base64 数据（估算时忽略长度，固定按 1500 Token 计） */
  readonly mimeType?: string;    /** 媒体 MIME 类型 */
}

/** 兼容 JimuBots SessionMessage 与多模态消息的通用消息视图。 */
export interface ContextMessage {
  readonly role: string;                                         /** 消息角色（user / assistant / toolResult 等） */
  readonly text?: string;                                        /** JimuBots 标准纯文本正文 */
  readonly content?: string | readonly ContextContentBlock[];    /** 多模态或 pi-ai 内容载荷 */
  readonly toolCalls?: readonly sessionHelpers.ToolCall[];       /** 助手发起的工具调用列表 */
  readonly toolCallId?: string;                                  /** 工具结果关联的调用 ID */
  readonly isError?: boolean;                                    /** 工具结果是否失败 */
  readonly timestamp?: number;                                   /** 消息毫秒时间戳 */
}

/** `estimateTokens` 与 `estimateTokensBreakdown` 单对象入参（`#783`）。 */
export interface EstimateTokensInput {
  readonly messages: readonly ContextMessage[];    /** 待估算的消息列表 */
  readonly systemBlocks?: readonly string[];       /** 可选系统提示词段落列表 */
  readonly tools?: readonly ToolSummary[];         /** 可选工具定义列表 */
}

/** 精细 Token 估算分项统计结果。 */
export interface TokenEstimateBreakdown {
  readonly totalTokens: number;    /** 估算总 Token 数（文本 + 图片） */
  readonly textTokens: number;     /** 剥离图片载荷后的文本估算 Token 数 */
  readonly imageTokens: number;    /** 图片固定计费 Token 数（imageCount * 1500） */
  readonly imageCount: number;     /** 识别到的图片块总数 */
}

/** `fitMessages` 单对象入参（`#783`）。 */
export interface FitMessagesInput<TMsg extends ContextMessage = ContextMessage> {
  readonly messages: readonly TMsg[];           /** 原始消息列表（绝不原地篡改） */
  readonly budget: number;                      /** 消息体允许占用的最大 Token 预算 */
  readonly keepRecent?: number;                 /** 必须原样保留的最近工具结果数与对话段数（默认 6） */
  readonly systemBlocks?: readonly string[];    /** 可选系统提示词段落（计入预算占用） */
  readonly tools?: readonly ToolSummary[];      /** 可选工具定义列表（计入预算占用） */
}

/** `fitMessages` 轻量裁剪输出结果。 */
export interface FitMessagesResult<TMsg extends ContextMessage = ContextMessage> {
  readonly messages: TMsg[];          /** 裁剪后的消息副本 */
  readonly tokensBefore: number;      /** 裁剪前估算总 Token 数 */
  readonly tokensAfter: number;       /** 裁剪后估算总 Token 数 */
  readonly trimmedCount: number;      /** 被替换省略的早期工具结果条数 */
  readonly droppedCount: number;      /** 被整段丢弃的早期对话消息条数 */
}

/** `fitAndCompactionPlan` 单对象入参（`#783`）。 */
export interface FitAndCompactionInput {
  readonly messages: readonly ContextMessage[];    /** 待检查压缩的会话消息列表 */
  readonly contextWindow: number;                  /** 模型上下文窗口总 Token 上限 */
  readonly ratio?: number;                         /** 触发摘要压缩的窗口比例（默认 0.8，须 0 < ratio <= 1） */
  readonly keepRecent?: number;                    /** 压缩后原样保留的最近消息条数（默认 6） */
  readonly sessionMeta: SessionMeta;               /** 会话扩展元数据（达阈值时强制清空尾部指纹并标重锚） */
  readonly systemBlocks?: readonly string[];       /** 可选系统提示词段落（计入当前总用量） */
  readonly tools?: readonly ToolSummary[];         /** 可选工具定义列表（计入当前总用量） */
  readonly sessionId?: string;                     /** 可选会话 ID（服务调用时用于发 trace/record） */
}

/** `fitAndCompactionPlan` 输出规划结果。 */
export interface FitAndCompactionResult {
  readonly shouldCompact: boolean;                         /** 是否达到阈值并需要触发摘要压缩 */
  readonly tokensBefore: number;                           /** 压缩前估算总 Token 数 */
  readonly tokensAfter: number;                            /** 规划后保留部分估算总 Token 数 */
  readonly thresholdTokens: number;                        /** 触发压缩阈值（floor(contextWindow * ratio)） */
  readonly compactionInput: string;                        /** 供压缩小会话消费的安全截短 JSON（未触发为空串） */
  readonly retainedMessages: readonly ContextMessage[];    /** 压缩后留存的近期消息列表 */
  readonly droppedCount: number;                           /** 纳入压缩范围而被移出活跃尾部的早期消息数 */
  readonly trimmedToolCount: number;                       /** 保留尾部若仍超窗口时额外省略的工具结果数 */
  readonly reanchored: boolean;                            /** 是否已清空 `injectedTailDigests` 并设置 `needsReanchor = true` */
}

/** context-fit 插件可选配置。 */
export interface ContextFitConfig {
  readonly ratio?: number;            /** 自动压缩阈值比例（默认 0.8） */
  readonly fitRatio?: number;         /** 请求前轻量裁剪预算比例（默认 0.9） */
  readonly keepRecent?: number;       /** 最近保留的工具结果与对话段数（默认 6） */
  readonly contextWindow?: number;    /** 默认模型上下文窗口大小（默认 128000） */
}

/**
 * 计算输入字符串的 12 位小写十六进制 MD5 指纹（耗时 < 0.05ms，用于前缀与段落级快速去重）。
 * @param text 待计算指纹的规范化文本。
 * @returns 12 位 MD5 十六进制串。
 */
export function computeMd5Fingerprint(text: string): string {
  return crypto.createHash('md5').update(text, 'utf8').digest('hex').slice(0, MD5_FINGERPRINT_LEN);
}

/**
 * 获取仅精确到天的日期字符串（`YYYY-MM-DD`），严禁把精确到秒的时间戳放入稳定前缀。
 * @param nowMs 可选毫秒时间戳，默认当前时间。
 * @returns `YYYY-MM-DD` 格式日期。
 */
export function getTodayDateDay(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * 按工具名 UTF-16 码点字典序稳定排序工具定义列表（不修改原数组），吃满模型端 KV Prompt Cache。
 * @param tools 原始工具摘要数组。
 * @returns 按 `name` 固定升序排列后的新工具数组。
 */
export function sortToolsByName(tools: readonly ToolSummary[]): ToolSummary[] {
  return [...tools].sort((leftTool, rightTool) => {
    if (leftTool.name < rightTool.name) return -1;
    if (leftTool.name > rightTool.name) return 1;

    return 0;
  });
}

/**
 * 确定性 JSON 序列化：按字典序递归排序对象键，确保工具 Schema 键序波动不击穿 MD5 指纹。
 * @param value 任意 JSON 兼容值。
 * @returns 确定性 JSON 字符串。
 */
function stableJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';

  if (Array.isArray(value)) return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;

  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of sortedKeys) {
    const entry = record[key];
    if (entry === undefined) {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${stableJsonStringify(entry)}`);
  }
  return `{${pairs.join(',')}}`;
}

/**
 * 估算单段文本的 UTF-8 字节近似 Token 数（按字节 ÷ 3 向上取整）。
 * @param text 文本内容。
 * @returns 估算 Token 数。
 */
function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;

  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

/**
 * 将未知数据做图片剥离序列化并计数图片总数，防止 base64 截图被误判为巨量文字 Token。
 * @param value 任意待估算结构。
 * @returns 剥离图片后的 JSON 文本与识别到的图片张数。
 */
function serializeWithImageStrip(value: unknown): { readonly strippedJson: string; readonly imageCount: number } {
  let imageCount = 0;
  const strippedJson = JSON.stringify(value, (_key: string, entry: unknown): unknown => {
    if (typeof entry === 'string' && entry.length > 128 && DATA_IMAGE_URL_RE.test(entry)) {
      imageCount += 1;
      return '[image]';
    }
    if (checks.isRecord(entry) && (entry.type === 'image' || entry.type === 'image_url')) {
      imageCount += 1;
      return { type: 'image' };
    }
    return entry;
  }) ?? '';

  return { strippedJson, imageCount };
}

/**
 * 估算消息列表、可选系统提示词与工具定义的 Token 分项明细（图片固定按 `1500` Token 计）。
 * @param input 单对象入参（包含 messages 及可选 systemBlocks/tools）。
 * @returns Token 估算分项统计对象。
 */
export function estimateTokensBreakdown(input: EstimateTokensInput): TokenEstimateBreakdown {
  const hasSystem = input.systemBlocks !== undefined && input.systemBlocks.length > 0;
  const hasTools = input.tools !== undefined && input.tools.length > 0;
  if (input.messages.length === 0 && !hasSystem && !hasTools) {
    return { totalTokens: 0, textTokens: 0, imageTokens: 0, imageCount: 0 };
  }

  const payload: Record<string, unknown> = { messages: input.messages };
  if (hasSystem) {
    payload.systemBlocks = input.systemBlocks;
  }
  if (hasTools) {
    payload.tools = input.tools;
  }

  const { strippedJson, imageCount } = serializeWithImageStrip(payload);
  const textTokens = estimateTextTokens(strippedJson);
  const imageTokens = imageCount * IMAGE_TOKENS;
  return {
    totalTokens: textTokens + imageTokens,
    textTokens,
    imageTokens,
    imageCount,
  };
}

/**
 * 估算消息列表、可选系统提示词与工具定义的总 Token 数（图片按固定 `1500` Token 计，单对象入参 `#783`）。
 * @param input 单对象入参（包含 messages 及可选 systemBlocks/tools）。
 * @returns 估算总 Token 数（非负整数）。
 */
export function estimateTokens(input: EstimateTokensInput): number {
  return estimateTokensBreakdown(input).totalTokens;
}

/**
 * 判断 UTF-16 码元是否为代理对高位（0xD800–0xDBFF）。
 * @param code UTF-16 码元值。
 * @returns 为高代理码元返回 true。
 */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * 判断 UTF-16 码元是否为代理对低位（0xDC00–0xDFFF）。
 * @param code UTF-16 码元值。
 * @returns 为低代理码元返回 true。
 */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 按头尾各留一半安全截短超长文本，切口落在 emoji 等 UTF-16 代理对中间时自动剥离半字，绝不产生孤立代理码点。
 * @param text 原始字符串。
 * @param maxChars 最大保留字符数。
 * @returns 截短后的安全字符串。
 */
function truncateHeadTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';

  const half = Math.max(1, Math.floor(maxChars / 2));
  let head = text.slice(0, half);
  if (head.length > 0 && isHighSurrogate(head.charCodeAt(head.length - 1))) {
    head = head.slice(0, -1);
  }
  let tail = text.slice(-half);
  if (tail.length > 0 && isLowSurrogate(tail.charCodeAt(0))) {
    tail = tail.slice(1);
  }
  const omittedChars = Math.max(0, text.length - head.length - tail.length);
  return `${head}\n…（中间省略 ${String(omittedChars)} 字）…\n${tail}`;
}

/**
 * 类型守卫：判断消息 content 是否为只读内容块数组（避免 `Array.isArray` 对只读数组产生 `any[]` 推断）。
 * @param content 消息 content 字段。
 * @returns 为内容块数组返回 true。
 */
function isContentBlockArray(
  content: string | readonly ContextContentBlock[] | undefined,
): content is readonly ContextContentBlock[] {
  return Array.isArray(content);
}

/**
 * 将单条消息转换为适合压缩小会话消费的安全短版：图片替换为 `[图片]`，超长文字与工具结果按上限截短。
 * @param message 原始消息。
 * @param maxChars 单块通用正文字符上限。
 * @returns 轻量安全的消息对象。
 */
function buildCompactionSafeMessage(message: ContextMessage, maxChars: number): ContextMessage {
  let textLimit = maxChars;
  if (message.role === 'toolResult') {
    textLimit = Math.min(maxChars, COMPACTION_TOOL_TEXT_MAX);
  }

  let safeText = message.text;
  if (typeof safeText === 'string') {
    if (DATA_IMAGE_URL_RE.test(safeText)) {
      safeText = '[图片]';
    }
    safeText = truncateHeadTailSafe(safeText, textLimit);
  }

  let safeContent = message.content;
  if (typeof safeContent === 'string') {
    if (DATA_IMAGE_URL_RE.test(safeContent)) {
      safeContent = '[图片]';
    }
    safeContent = truncateHeadTailSafe(safeContent, textLimit);
  }
  if (isContentBlockArray(safeContent)) {
    safeContent = safeContent.map((block): ContextContentBlock => {
      if (block.type === 'image' || block.type === 'image_url') {
        return { type: 'text', text: '[图片]' };
      }
      if (typeof block.text === 'string') {
        return { ...block, text: truncateHeadTailSafe(block.text, textLimit) };
      }
      if (typeof block.thinking === 'string') {
        return { ...block, thinking: truncateHeadTailSafe(block.thinking, maxChars) };
      }
      return block;
    });
  }

  let safeToolCalls = message.toolCalls;
  if (safeToolCalls !== undefined && safeToolCalls.length > 0) {
    safeToolCalls = safeToolCalls.map((call) => {
      const serializedArgs = JSON.stringify(call.arguments);
      if (serializedArgs.length <= maxChars) return call;

      return {
        ...call,
        arguments: { truncatedArgs: truncateHeadTailSafe(serializedArgs, maxChars) },
      };
    });
  }

  return {
    ...message,
    text: safeText,
    content: safeContent,
    toolCalls: safeToolCalls,
  };
}

/**
 * 拼装受控预算内的压缩输入 JSON（严格控制在 `budget` Token 以内，确保压缩小会话自己不炸窗口）。
 * @param messages 需要压成摘要的早期消息列表。
 * @param budget 压缩小会话允许消费的 Token 预算。
 * @returns 严格可控的压缩输入 JSON 文本。
 */
function buildSafeCompactionInput(messages: readonly ContextMessage[], budget: number): string {
  if (messages.length === 0) return '[]';

  const blockMaxChars = Math.max(COMPACTION_TEXT_MIN, Math.floor(budget / 4));
  const shortened = messages.map((msg) => buildCompactionSafeMessage(msg, blockMaxChars));
  if (estimateTokens({ messages: shortened }) <= budget) return JSON.stringify(shortened);

  //M 单轮总体积仍超预算时，保住最新一条并尽力留首条，中间用省略说明衔接。
  const skipNotice: ContextMessage = {
    role: 'user',
    text: `（中间 ${String(shortened.length)} 条历史消息因体积过大未全量送入压缩）`,
    timestamp: Date.now(),
  };
  const reserveTokens = estimateTokens({ messages: [skipNotice] });
  const latest = shortened.slice(-1);
  let remainingBudget = budget - reserveTokens - estimateTokens({ messages: latest });

  let head: ContextMessage[] = [];
  if (shortened.length > 1) {
    const firstTokens = estimateTokens({ messages: [shortened[0]] });
    if (firstTokens <= remainingBudget) {
      head = [shortened[0]];
      remainingBudget -= firstTokens;
    }
  }

  let tailStart = shortened.length - 1;
  while (tailStart > head.length) {
    const candidateTokens = estimateTokens({ messages: [shortened[tailStart - 1]] });
    if (candidateTokens > remainingBudget) {
      break;
    }
    remainingBudget -= candidateTokens;
    tailStart -= 1;
  }

  const skippedCount = tailStart - head.length;
  let kept = [...head, ...shortened.slice(tailStart)];
  if (skippedCount > 0) {
    const realNotice: ContextMessage = {
      role: 'user',
      text: `（中间省略 ${String(skippedCount)} 条较长历史消息）`,
      timestamp: Date.now(),
    };
    kept = [...head, realNotice, ...shortened.slice(tailStart)];
  }

  const json = JSON.stringify(kept);
  if (estimateTokens({ messages: kept }) <= budget) return json;

  return truncateHeadTailSafe(json, Math.max(COMPACTION_TEXT_MIN, budget));
}

/**
 * 提取工具结果消息内的原始字符长度（兼容 `text` 与多模态 `content` 数组）。
 * @param message 工具结果消息。
 * @returns 字符总数。
 */
function getToolResultCharLength(message: ContextMessage): number {
  let len = message.text?.length ?? 0;
  if (typeof message.content === 'string') {
    len += message.content.length;
  }
  if (isContentBlockArray(message.content)) {
    for (const block of message.content) {
      if (typeof block.text === 'string') {
        len += block.text.length;
      }
    }
  }
  return len;
}

/**
 * 将单条旧工具结果替换为简短省略占位消息，保留原消息角色与 `toolCallId` 链路完整性。
 * @param message 原工具结果消息。
 * @param order 省略序号（从 1 起）。
 * @returns 省略占位副本。
 */
function createTrimmedToolMessage<TMsg extends ContextMessage>(message: TMsg, order: number): TMsg {
  const origChars = getToolResultCharLength(message);
  const notice = `（第 ${String(order)} 条工具结果已省略，以装进模型上下文：原来 ${String(origChars)} 字。要用就重新调工具。）`;
  let nextText = message.text;
  if (message.text !== undefined || message.content === undefined) {
    nextText = notice;
  }
  let nextContent = message.content;
  if (typeof message.content === 'string') {
    nextContent = notice;
  }
  if (isContentBlockArray(message.content)) {
    nextContent = [{ type: 'text', text: notice }];
  }
  return {
    ...message,
    text: nextText,
    content: nextContent,
  };
}

/**
 * 将消息切分为完整对话轮段：单条 user 自成一段，assistant 连同紧随的 toolResult 同属一段防拆断工具链。
 * @param messages 消息列表。
 * @returns 每段对应的原数组下标分组列表。
 */
function groupMessageSegments(messages: readonly ContextMessage[]): number[][] {
  const segments: number[][] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const msg = messages[index];
    const lastSegment = segments[segments.length - 1];
    if (msg.role === 'toolResult' && lastSegment !== undefined) {
      lastSegment.push(index);
      continue;
    }
    segments.push([index]);
  }
  return segments;
}

/**
 * 读取或初始化 `sessionMeta.promptFingerprints`（拦截原型保留键，不改变其他插件扩展字段）。
 * @param sessionMeta 会话扩展元数据。
 * @returns 可写指纹状态对象引用。
 */
function ensurePromptFingerprints(sessionMeta: SessionMeta): PromptFingerprintsState {
  if (!checks.isRecord(sessionMeta.promptFingerprints)) {
    const fresh: PromptFingerprintsState = {};
    sessionMeta.promptFingerprints = fresh;
    return fresh;
  }
  return sessionMeta.promptFingerprints;
}

/**
 * 读取或初始化 `sessionMeta.injectedTailDigests` 数组，确保以纯字符串数组落库兼容 `JSON.stringify`。
 * @param sessionMeta 会话扩展元数据。
 * @returns 已注入尾部指纹字符串数组。
 */
function ensureInjectedTailDigests(sessionMeta: SessionMeta): string[] {
  if (!Array.isArray(sessionMeta.injectedTailDigests)) {
    const fresh: string[] = [];
    sessionMeta.injectedTailDigests = fresh;
    return fresh;
  }
  return sessionMeta.injectedTailDigests;
}

/**
 * 归一化技能目录入参为稳定文本（数组条目按字典序排序后合并，消除顺序抖动）。
 * @param skillCatalog 技能索引字符串或条目数组。
 * @returns 归一化后的技能目录文本。
 */
function normalizeSkillCatalogText(skillCatalog: string | readonly string[] | undefined): string {
  if (skillCatalog === undefined) return '';
  if (typeof skillCatalog === 'string') return skillCatalog;

  return [...skillCatalog].sort().join('\n');
}

/**
 * 归一化动态尾部块数组，保证字符串与对象入参均带齐 source/kind/content。
 * @param blocks 原始尾部块清单。
 * @returns 标准化动态尾部块数组。
 */
function normalizeTailBlocks(
  blocks: ReadonlyArray<DynamicTailBlock | string> | undefined,
): DynamicTailBlock[] {
  if (blocks === undefined) return [];

  const out: DynamicTailBlock[] = [];
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const entry = blocks[idx];
    if (typeof entry === 'string') {
      out.push({
        id: `tail_${String(idx + 1)}`,
        source: 'dynamic_tail',
        content: entry,
        kind: 'custom',
      });
      continue;
    }
    out.push(entry);
  }
  return out;
}

/**
 * 拼装第 1 轮不可变的稳定系统前缀（DeepSeek Harness 基础身份置顶，随后 SOUL / USER / SKILLS 与天级日期，绝不掺入秒级时间戳或动态任务）。
 * @param parts 稳定前缀各组成部分。
 * @returns 规范化后的稳定系统前缀文本。
 */
function buildStableSystemPrefix(parts: {
  readonly harnessBasePrompt: string;    /** 可选 DeepSeek Harness 基础身份提示词（置于最前） */
  readonly soulText: string;             /** SOUL.md 基因文本 */
  readonly userText: string;             /** USER.md 偏好文本 */
  readonly skillText: string;            /** 技能索引文本 */
  readonly dateDay: string;              /** 天级日期 YYYY-MM-DD */
}): string {
  const sections: string[] = [];
  if (parts.harnessBasePrompt.trim().length > 0) {
    sections.push(parts.harnessBasePrompt.trim());
  }
  if (parts.soulText.trim().length > 0) {
    sections.push(`# SOUL\n${parts.soulText.trim()}`);
  }
  if (parts.userText.trim().length > 0) {
    sections.push(`# USER\n${parts.userText.trim()}`);
  }
  if (parts.skillText.trim().length > 0) {
    sections.push(`# SKILLS\n${parts.skillText.trim()}`);
  }
  sections.push(`# DATE\n${parts.dateDay}`);
  return sections.join('\n\n');
}

/**
 * 构建单一前缀分段追踪统计条目。
 * @param key 分段标识。
 * @param source 来源标签。
 * @param text 段落内容。
 * @param md5 12 位 MD5 指纹。
 * @param status 比对状态。
 * @returns 轨迹面板展示明细。
 */
function buildPrefixTrace(
  key: string,
  source: string,
  text: string,
  md5: string,
  status: PromptSegmentStatus,
): PromptSectionTrace {
  return {
    key,
    zone: 'prefix',
    source,
    md5,
    status,
    bytes: Buffer.byteLength(text, 'utf8'),
    estimatedTokens: estimateTextTokens(text),
  };
}

/**
 * 稳定前缀拼装与 12 位 MD5 指纹去重纯函数（`#783` 单对象入参）：
 * - 第 1 轮（或压缩重锚后）冻结构建仅含 SOUL/USER/SKILLS/天级日期/排序工具 的稳定前缀；
 * - 第 2~N 轮逐段比对 12 位 MD5：未变跳过重拼保持字节零改动；基因变动绝不改头部，而是生成 `<context-delta>` 落尾部；
 * - 动态任务、精确时间戳与记忆召回强制落尾部并通过 `sessionMeta.injectedTailDigests` 去重。
 * @param input 单对象组装入参。
 * @returns 冻结前缀、排序工具、尾部增量块及分段指纹轨迹。
 */
export function assemblePrompt(input: AssemblePromptInput): AssemblePromptResult {
  const harnessBasePrompt = (input.harnessBasePrompt ?? '').trim();
  const soulText = input.soulText ?? '';
  const userText = input.userText ?? '';
  const skillText = normalizeSkillCatalogText(input.skillCatalog);
  const sortedTools = sortToolsByName(input.tools ?? []);
  const dateDay = input.dateDay ?? getTodayDateDay();
  const tailInputs = normalizeTailBlocks(input.dynamicTailBlocks);

  const fingerprints = ensurePromptFingerprints(input.sessionMeta);
  const injectedDigests = ensureInjectedTailDigests(input.sessionMeta);
  const needsReanchor = input.sessionMeta.needsReanchor === true;
  const isColdStart = fingerprints.frozenPrefix === undefined || needsReanchor;

  const harnessBaseMd5 = computeMd5Fingerprint(harnessBasePrompt);
  const soulMd5 = computeMd5Fingerprint(soulText);
  const userMd5 = computeMd5Fingerprint(userText);
  const skillsMd5 = computeMd5Fingerprint(skillText);
  const serializedTools = stableJsonStringify(sortedTools);
  const toolsMd5 = computeMd5Fingerprint(serializedTools);

  const sectionTraces: PromptSectionTrace[] = [];
  const tailBlocks: TailInjectionBlock[] = [];
  let systemPrefix = '';
  let hasPrefixDelta = false;

  //M 1. 稳定前缀区：首轮或触发压缩重锚时建档冻结；其余轮次严格保持头部字节不变，改动一律转尾部 Diff。
  if (isColdStart) {
    systemPrefix = buildStableSystemPrefix({ harnessBasePrompt, soulText, userText, skillText, dateDay });
    if (harnessBasePrompt.length > 0) {
      fingerprints.harnessBase = harnessBaseMd5;
      sectionTraces.push(
        buildPrefixTrace('harnessBase', 'DeepSeekHarness', harnessBasePrompt, harnessBaseMd5, 'first_inject'),
      );
    }
    fingerprints.soul = soulMd5;
    fingerprints.user = userMd5;
    fingerprints.skills = skillsMd5;
    fingerprints.tools = toolsMd5;
    fingerprints.dateDay = dateDay;
    fingerprints.frozenPrefix = systemPrefix;
    fingerprints.frozenPrefixMd5 = computeMd5Fingerprint(systemPrefix);
    input.sessionMeta.needsReanchor = false;

    sectionTraces.push(buildPrefixTrace('soul', 'SOUL.md', soulText, soulMd5, 'first_inject'));
    sectionTraces.push(buildPrefixTrace('user', 'USER.md', userText, userMd5, 'first_inject'));
    sectionTraces.push(buildPrefixTrace('skills', 'SKILLS.md', skillText, skillsMd5, 'first_inject'));
    sectionTraces.push(buildPrefixTrace('tools', 'Tools', serializedTools, toolsMd5, 'first_inject'));
  }

  if (!isColdStart) {
    systemPrefix = fingerprints.frozenPrefix ?? '';

    const prefixChecks: Array<{
      readonly key: 'harnessBase' | 'soul' | 'user' | 'skills' | 'tools';    /** 前缀字段键名 */
      readonly source: string;                                               /** 展示来源名 */
      readonly text: string;                                                 /** 当前内容原文 */
      readonly md5: string;                                                  /** 当前 12 位 MD5 */
      readonly prevMd5: string | undefined;                                  /** 上一轮记录的 12 位 MD5 */
    }> = [
      { key: 'soul', source: 'SOUL.md', text: soulText, md5: soulMd5, prevMd5: fingerprints.soul },
      { key: 'user', source: 'USER.md', text: userText, md5: userMd5, prevMd5: fingerprints.user },
      { key: 'skills', source: 'SKILLS.md', text: skillText, md5: skillsMd5, prevMd5: fingerprints.skills },
      { key: 'tools', source: 'Tools', text: serializedTools, md5: toolsMd5, prevMd5: fingerprints.tools },
    ];
    if (harnessBasePrompt.length > 0 || fingerprints.harnessBase !== undefined) {
      prefixChecks.unshift({
        key: 'harnessBase',
        source: 'DeepSeekHarness',
        text: harnessBasePrompt,
        md5: harnessBaseMd5,
        prevMd5: fingerprints.harnessBase,
      });
    }

    for (const seg of prefixChecks) {
      if (seg.md5 === seg.prevMd5) {
        sectionTraces.push(buildPrefixTrace(seg.key, seg.source, seg.text, seg.md5, 'md5_hit_skip'));
        continue;
      }

      hasPrefixDelta = true;
      fingerprints[seg.key] = seg.md5;
      const deltaTag = `<context-delta section="${seg.key}" source="${seg.source}" md5="${seg.md5}">`;
      const deltaContent = `${deltaTag}\n${seg.text}\n</context-delta>`;
      const deltaDigest = computeMd5Fingerprint(`delta:${seg.key}:${seg.md5}`);
      if (!injectedDigests.includes(deltaDigest)) {
        injectedDigests.push(deltaDigest);
      }
      tailBlocks.push({
        key: `delta:${seg.key}`,
        source: seg.source,
        status: 'content_changed_delta',
        md5: seg.md5,
        content: deltaContent,
      });
      sectionTraces.push(buildPrefixTrace(seg.key, seg.source, seg.text, seg.md5, 'content_changed_delta'));
    }

    //M 跨自然日时同样走尾部增量，绝不击穿首轮冻结前缀的 KV Cache。
    if (fingerprints.dateDay !== dateDay) {
      hasPrefixDelta = true;
      fingerprints.dateDay = dateDay;
      const dayDigest = computeMd5Fingerprint(`date:${dateDay}`);
      if (!injectedDigests.includes(dayDigest)) {
        injectedDigests.push(dayDigest);
      }
      tailBlocks.push({
        key: 'delta:date',
        source: 'Date',
        status: 'content_changed_delta',
        md5: dayDigest,
        content: `<context-delta section="date" source="Date" md5="${dayDigest}">\n${dateDay}\n</context-delta>`,
      });
    }
  }

  //M 2. 动态尾部区（精确时间戳 / 动态任务 / 记忆召回）：按内容指纹去重，已注入过的跳过，新增内容追加到尾部。
  for (let idx = 0; idx < tailInputs.length; idx += 1) {
    const block = tailInputs[idx];
    const blockKey = block.id ?? `tail:${block.source}:${String(idx + 1)}`;
    const blockMd5 = computeMd5Fingerprint(`${block.source}\n${block.content}`);
    const alreadyInjected = injectedDigests.includes(blockMd5);

    if (alreadyInjected) {
      sectionTraces.push({
        key: blockKey,
        zone: 'tail',
        source: block.source,
        md5: blockMd5,
        status: 'md5_hit_skip',
        bytes: Buffer.byteLength(block.content, 'utf8'),
        estimatedTokens: estimateTextTokens(block.content),
      });
      continue;
    }

    injectedDigests.push(blockMd5);
    tailBlocks.push({
      key: blockKey,
      source: block.source,
      status: 'recall_append',
      md5: blockMd5,
      content: block.content,
    });
    sectionTraces.push({
      key: blockKey,
      zone: 'tail',
      source: block.source,
      md5: blockMd5,
      status: 'recall_append',
      bytes: Buffer.byteLength(block.content, 'utf8'),
      estimatedTokens: estimateTextTokens(block.content),
    });
  }

  let skipCount = 0;
  for (const trace of sectionTraces) {
    if (trace.status === 'md5_hit_skip') {
      skipCount += 1;
    }
  }
  let cacheHitRatio = 0;
  if (sectionTraces.length > 0) {
    cacheHitRatio = Number((skipCount / sectionTraces.length).toFixed(4));
  }

  const prefixMd5 = fingerprints.frozenPrefixMd5 ?? computeMd5Fingerprint(systemPrefix);
  const md5Hit = !isColdStart && !hasPrefixDelta;
  const tailText = tailBlocks.map((block) => block.content).join('\n\n');

  return {
    systemPrefix,
    prefixMd5,
    sortedTools,
    tailBlocks,
    tailText,
    sectionTraces,
    md5Hit,
    cacheHitRatio,
  };
}

/**
 * 轻量上下文窗口裁剪纯函数（`#783` 单对象入参）：先省略旧工具结果，仍超预算则按完整对话段丢弃早期历史，绝不篡改原数组。
 * @param input 裁剪入参（消息、预算、保留条数及可选系统/工具占位）。
 * @returns 裁剪后消息副本与 Token/条数统计。
 */
export function fitMessages<TMsg extends ContextMessage = ContextMessage>(
  input: FitMessagesInput<TMsg>,
): FitMessagesResult<TMsg> {
  const keepRecent = input.keepRecent ?? DEFAULT_KEEP_RECENT;
  const current: TMsg[] = [...input.messages];
  const tokensBefore = estimateTokens({
    messages: current,
    systemBlocks: input.systemBlocks,
    tools: input.tools,
  });
  if (tokensBefore <= input.budget) {
    return {
      messages: current,
      tokensBefore,
      tokensAfter: tokensBefore,
      trimmedCount: 0,
      droppedCount: 0,
    };
  }

  //M 阶段一：从最旧的 toolResult 开始替换为省略占位文本，保住最近 keepRecent 条工具结果。
  let currentTokens = tokensBefore;
  const toolIndices: number[] = [];
  for (let idx = 0; idx < current.length; idx += 1) {
    if (current[idx].role === 'toolResult') {
      toolIndices.push(idx);
    }
  }

  let trimmedCount = 0;
  const trimLimit = Math.max(0, toolIndices.length - keepRecent);
  for (let order = 0; order < trimLimit; order += 1) {
    if (currentTokens <= input.budget) {
      break;
    }
    const targetIdx = toolIndices[order];
    const oldMsg = current[targetIdx];
    const replaced = createTrimmedToolMessage(oldMsg, order + 1);
    const oldTokens = estimateTokens({ messages: [oldMsg] });
    const newTokens = estimateTokens({ messages: [replaced] });
    current[targetIdx] = replaced;
    currentTokens += newTokens - oldTokens;
    trimmedCount += 1;
  }

  if (currentTokens <= input.budget) {
    return {
      messages: current,
      tokensBefore,
      tokensAfter: currentTokens,
      trimmedCount,
      droppedCount: 0,
    };
  }

  //M 阶段二：按完整对话段丢弃早期消息，誓死保住最后一条 user 消息所在段及最近 keepRecent 段。
  const segments = groupMessageSegments(current);
  let lastUserSeg = -1;
  for (let idx = segments.length - 1; idx >= 0; idx -= 1) {
    const firstMsgIdx = segments[idx][0];
    if (firstMsgIdx !== undefined && current[firstMsgIdx].role === 'user') {
      lastUserSeg = idx;
      break;
    }
  }
  let userBound = segments.length;
  if (lastUserSeg >= 0) {
    userBound = lastUserSeg;
  }

  const maxCutSegments = Math.min(segments.length - keepRecent, userBound);
  let cutSegments = 0;
  let droppedCount = 0;
  while (currentTokens > input.budget && cutSegments < maxCutSegments) {
    const segIndices = segments[cutSegments] ?? [];
    const segMsgs = segIndices.map((msgIdx) => current[msgIdx]);
    currentTokens -= estimateTokens({ messages: segMsgs });
    droppedCount += segIndices.length;
    cutSegments += 1;
  }

  let finalMessages = current;
  if (cutSegments > 0) {
    const keepStartIndex = segments[cutSegments]?.[0] ?? current.length;
    const noticeMsg = {
      role: 'user',
      text: `（更早的 ${String(droppedCount)} 条对话已省略，以装进模型上下文；需要的话请重新检索或询问。）`,
      timestamp: Date.now(),
    } as unknown as TMsg;
    finalMessages = [noticeMsg, ...current.slice(keepStartIndex)];
  }

  const tokensAfter = estimateTokens({
    messages: finalMessages,
    systemBlocks: input.systemBlocks,
    tools: input.tools,
  });
  return {
    messages: finalMessages,
    tokensBefore,
    tokensAfter,
    trimmedCount,
    droppedCount,
  };
}

/**
 * Token 估算与上下文压缩重锚规划纯函数（`#783` 单对象入参）：
 * 达到窗口阈值（默认 80%）时生成安全截短的压缩小会话输入，并**强制清空 `sessionMeta.injectedTailDigests` +
 * 设置 `sessionMeta.needsReanchor = true`**，彻底封死压缩后尾部 MD5 假命中导致基因/任务锁失忆坑。
 * @param input 压缩规划单对象入参。
 * @returns 压缩触发结论、安全截短输入、留存消息及重锚标记。
 */
export function fitAndCompactionPlan(input: FitAndCompactionInput): FitAndCompactionResult {
  if (!Number.isFinite(input.contextWindow) || input.contextWindow <= 0) {
    throw new Error(`context-fit：contextWindow 必须为正数，实际为 ${String(input.contextWindow)}`);
  }

  const ratio = input.ratio ?? DEFAULT_COMPACTION_RATIO;
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
    throw new Error(`context-fit：ratio 必须在 (0, 1] 区间内，实际为 ${String(ratio)}`);
  }

  const keepRecent = input.keepRecent ?? DEFAULT_KEEP_RECENT;
  if (!Number.isInteger(keepRecent) || keepRecent < 0) {
    throw new Error(`context-fit：keepRecent 必须为非负整数，实际为 ${String(keepRecent)}`);
  }

  const tokensBefore = estimateTokens({
    messages: input.messages,
    systemBlocks: input.systemBlocks,
    tools: input.tools,
  });
  const thresholdTokens = Math.floor(input.contextWindow * ratio);
  if (tokensBefore < thresholdTokens) {
    return {
      shouldCompact: false,
      tokensBefore,
      tokensAfter: tokensBefore,
      thresholdTokens,
      compactionInput: '',
      retainedMessages: [...input.messages],
      droppedCount: 0,
      trimmedToolCount: 0,
      reanchored: false,
    };
  }

  //M 达到压缩阈值：强制清空已注入尾部 MD5 集合并置重锚标记，下一轮必定重锚基因与任务锁！
  input.sessionMeta.injectedTailDigests = [];
  input.sessionMeta.needsReanchor = true;

  //M 按完整对话段界线划分待压缩历史与近期原样保留的消息（避免拆断 assistant toolCalls 与 toolResult）。
  const segments = groupMessageSegments(input.messages);
  let splitMsgIndex = 0;
  if (segments.length > keepRecent && keepRecent > 0) {
    const keepStartSeg = segments.length - keepRecent;
    splitMsgIndex = segments[keepStartSeg]?.[0] ?? 0;
  }
  if (splitMsgIndex === 0 && input.messages.length > 1) {
    splitMsgIndex = Math.max(1, input.messages.length - 1);
  }
  if (splitMsgIndex === 0 && input.messages.length === 1) {
    splitMsgIndex = 1;
  }

  const olderToCompact = input.messages.slice(0, splitMsgIndex);
  const rawRetained = input.messages.slice(splitMsgIndex);
  const compactionBudget = Math.max(COMPACTION_TEXT_MIN, Math.floor(input.contextWindow * COMPACTION_INPUT_SHARE));
  const compactionInput = buildSafeCompactionInput(olderToCompact, compactionBudget);

  //M 对保留下来的近期消息叠加轻量窗口护栏，确保即便单条近期工具输出超大也不会冲破 contextWindow。
  const fitResult = fitMessages({
    messages: rawRetained,
    budget: input.contextWindow,
    keepRecent,
    systemBlocks: input.systemBlocks,
    tools: input.tools,
  });

  return {
    shouldCompact: true,
    tokensBefore,
    tokensAfter: fitResult.tokensAfter,
    thresholdTokens,
    compactionInput,
    retainedMessages: fitResult.messages,
    droppedCount: olderToCompact.length + fitResult.droppedCount,
    trimmedToolCount: fitResult.trimmedCount,
    reanchored: true,
  };
}

/**
 * 校验并归一化 `context-fit` 插件启动配置。
 * @param rawConfig 来自 config.yaml 的原始配置对象。
 * @returns 强类型配置。
 */
function parseContextFitConfig(rawConfig: unknown): Required<ContextFitConfig> {
  if (rawConfig === undefined || rawConfig === null) {
    return {
      ratio: DEFAULT_COMPACTION_RATIO,
      fitRatio: DEFAULT_FIT_RATIO,
      keepRecent: DEFAULT_KEEP_RECENT,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
    };
  }
  if (!checks.isRecord(rawConfig)) {
    throw new Error('context-fit 插件配置必须为对象');
  }

  let ratio = DEFAULT_COMPACTION_RATIO;
  if (rawConfig.ratio !== undefined) {
    const rawRatio = rawConfig.ratio;
    if (typeof rawRatio !== 'number' || !Number.isFinite(rawRatio) || rawRatio <= 0 || rawRatio > 1) {
      throw new Error('context-fit 的 ratio 必须大于 0 且不大于 1');
    }
    ratio = rawRatio;
  }

  let fitRatio = DEFAULT_FIT_RATIO;
  if (rawConfig.fitRatio !== undefined) {
    if (
      typeof rawConfig.fitRatio !== 'number'
      || !Number.isFinite(rawConfig.fitRatio)
      || rawConfig.fitRatio <= 0
      || rawConfig.fitRatio > 1
    ) {
      throw new Error('context-fit 的 fitRatio 必须大于 0 且不大于 1');
    }
    fitRatio = rawConfig.fitRatio;
  }

  let keepRecent = DEFAULT_KEEP_RECENT;
  if (rawConfig.keepRecent !== undefined) {
    const rawKeep = rawConfig.keepRecent;
    if (typeof rawKeep !== 'number' || !Number.isInteger(rawKeep) || rawKeep < 0) {
      throw new Error('context-fit 的 keepRecent 必须为非负整数');
    }
    keepRecent = rawKeep;
  }

  let contextWindow = DEFAULT_CONTEXT_WINDOW;
  if (rawConfig.contextWindow !== undefined) {
    if (
      typeof rawConfig.contextWindow !== 'number'
      || !Number.isInteger(rawConfig.contextWindow)
      || rawConfig.contextWindow <= 0
    ) {
      throw new Error('context-fit 的 contextWindow 必须为正整数');
    }
    contextWindow = rawConfig.contextWindow;
  }

  return { ratio, fitRatio, keepRecent, contextWindow };
}

/**
 * 从 config.yaml 原始供应商配置或会话元数据解析目标模型的上下文窗口大小。
 * @param ctx Cordis 上下文句柄。
 * @param req 当前会话请求。
 * @param fallbackWindow 默认兜底窗口值。
 * @returns 正整数上下文窗口大小。
 */
function resolveModelContextWindow(ctx: cordis.Context, req: ChatRequest, fallbackWindow: number): number {
  const sessionOverride = req.session.getMeta<unknown>('contextWindow');
  if (typeof sessionOverride === 'number' && Number.isInteger(sessionOverride) && sessionOverride > 0) {
    return sessionOverride;
  }

  const slashIdx = req.model.indexOf('/');
  if (slashIdx > 0 && slashIdx < req.model.length - 1) {
    const providerId = req.model.slice(0, slashIdx).trim();
    const modelId = req.model.slice(slashIdx + 1).trim();
    const rawProviders = ctx.resources.config.raw.providers;
    if (checks.isRecord(rawProviders)) {
      const rawProvider = rawProviders[providerId];
      if (checks.isRecord(rawProvider) && checks.isRecord(rawProvider.models)) {
        const rawModel = rawProvider.models[modelId];
        if (checks.isRecord(rawModel) && typeof rawModel.context_window === 'number' && rawModel.context_window > 0) {
          return rawModel.context_window;
        }
      }
    }
  }

  return fallbackWindow;
}

/**
 * 上下文提示词缓存拼装与压缩重锚服务（Cordis Service: contextFit）：
 * 在 `session/before-model` 自动对工具按名排序、执行轻量窗口裁剪护栏，并向 `trace` 发射指标快照。
 */
export class ContextFitService extends cordis.Service {
  private readonly settings: Required<ContextFitConfig>;  /** 已校验的上下文压缩与裁剪配置 */

  /**
   * 初始化 ContextFit 服务并抢先挂接 `session/before-model`（`prepend: true` 确保在模型调用前完成排序与裁剪）。
   * @param ctx Cordis 上下文句柄。
   * @param settings 已校验配置项。
   */
  constructor(ctx: cordis.Context, settings: Required<ContextFitConfig>) {
    super(ctx, 'contextFit');
    this.settings = settings;

    ctx.on(
      'session/before-model',
      (req: ChatRequest) => {
        this.handleBeforeModel(req);
      },
      { prepend: true },
    );
  }

  /**
   * 稳定前缀拼装与 12 位 MD5 指纹去重（`#783` 单对象入参），并自动发射 `trace/record` 快照事件供右侧面板渲染。
   * @param input 拼装入参。
   * @returns 冻结稳定前缀、排序工具列表、尾部增量与指纹追踪明细。
   */
  assemblePrompt(input: AssemblePromptInput): AssemblePromptResult {
    const result = assemblePrompt(input);
    this.emitTraceSafe({
      sessionId: input.sessionId,
      eventName: 'context-fit/assemble',
      kind: 'context-fit',
      source: 'ContextFitService.assemblePrompt',
      facts: {
        prefixMd5: result.prefixMd5,
        md5Hit: result.md5Hit,
        cacheHitRatio: result.cacheHitRatio,
        prefixBytes: Buffer.byteLength(result.systemPrefix, 'utf8'),
        tailBlockCount: result.tailBlocks.length,
        statuses: result.sectionTraces.map((seg) => `${seg.key}:${seg.status}`).join(','),
      },
      snapshot: {
        systemPrefix: result.systemPrefix,
        tailText: result.tailText,
        sectionTraces: result.sectionTraces,
        sortedToolNames: result.sortedTools.map((tool) => tool.name),
      },
    });
    return result;
  }

  /**
   * 估算消息体与可选系统块/工具定义的 Token 数（图片按固定 `1500` Token 计，`#783` 单对象入参）。
   * @param input 估算入参。
   * @returns 估算总 Token 数。
   */
  estimateTokens(input: EstimateTokensInput): number {
    return estimateTokens(input);
  }

  /**
   * 估算消息体 Token 分项明细（区分文本 Token 与图片固定 Token，`#783` 单对象入参）。
   * @param input 估算入参。
   * @returns Token 分项统计对象。
   */
  estimateTokensBreakdown(input: EstimateTokensInput): TokenEstimateBreakdown {
    return estimateTokensBreakdown(input);
  }

  /**
   * 执行请求消息副本轻量裁剪（`#783` 单对象入参）。
   * @param input 裁剪入参。
   * @returns 裁剪后消息副本与统计指标。
   */
  fitMessages<TMsg extends ContextMessage = ContextMessage>(
    input: FitMessagesInput<TMsg>,
  ): FitMessagesResult<TMsg> {
    return fitMessages(input);
  }

  /**
   * 执行阈值检查、生成安全截短压缩输入并在触发时强制清空 `injectedTailDigests` 标记重锚（`#783` 单对象入参）。
   * @param input 压缩规划入参。
   * @returns 压缩触发状态、安全输入文本与重锚标记。
   */
  fitAndCompactionPlan(input: FitAndCompactionInput): FitAndCompactionResult {
    const plan = fitAndCompactionPlan(input);
    this.emitTraceSafe({
      sessionId: input.sessionId,
      eventName: 'context-fit/compaction-plan',
      kind: 'context-fit',
      source: 'ContextFitService.fitAndCompactionPlan',
      facts: {
        shouldCompact: plan.shouldCompact,
        reanchored: plan.reanchored,
        tokensBefore: plan.tokensBefore,
        tokensAfter: plan.tokensAfter,
        thresholdTokens: plan.thresholdTokens,
        droppedCount: plan.droppedCount,
      },
      snapshot: {
        shouldCompact: plan.shouldCompact,
        reanchored: plan.reanchored,
        tokensBefore: plan.tokensBefore,
        tokensAfter: plan.tokensAfter,
        thresholdTokens: plan.thresholdTokens,
        compactionInput: plan.compactionInput,
      },
    });
    return plan;
  }

  /**
   * 关口一（`session/before-model`）自动护栏：
   * 1. 原地按名排序 `req.tools` 吃满 KV Cache；
   * 2. 比对本轮工具与系统文本 12 位 MD5 计算 `md5Hit`；
   * 3. 超过预算时轻量裁剪 `req.messages` 副本（不改动 `session.messages`）并在丢消息时置重锚标记；
   * 4. 向 `trace` 发射 `tokensBefore -> tokensAfter` 与 `md5Hit` 指标。
   * @param req 当前模型请求载荷。
   */
  private handleBeforeModel(req: ChatRequest): void {
    //M 1. 按工具名稳定升序原地重排 req.tools，确保后续模型适配器与后端拿到固定顺序。
    const sortedTools = sortToolsByName(req.tools);
    req.tools.splice(0, req.tools.length, ...sortedTools);

    //M 2. 评估本轮工具清单与前置系统块的 12 位 MD5 指纹命中状态。
    const fingerprints = ensurePromptFingerprints(req.session.row.meta);
    const toolsMd5 = computeMd5Fingerprint(stableJsonStringify(sortedTools));
    const systemMd5 = computeMd5Fingerprint(req.system.join('\n\n'));
    const hasBaseline = fingerprints.beforeModelTools !== undefined || fingerprints.frozenPrefix !== undefined;
    const toolsMatched = fingerprints.beforeModelTools === toolsMd5;
    const systemMatched = fingerprints.beforeModelSystem === systemMd5;
    const notReanchoring = req.session.row.meta.needsReanchor !== true;
    const md5Hit = hasBaseline && toolsMatched && systemMatched && notReanchoring;
    fingerprints.beforeModelTools = toolsMd5;
    fingerprints.beforeModelSystem = systemMd5;

    //M 3. 计算裁剪前 Token 并执行轻量预算裁剪护栏（只改 req.messages 请求副本）。
    const contextWindow = resolveModelContextWindow(this.ctx, req, this.settings.contextWindow);
    const fitBudget = Math.max(COMPACTION_TEXT_MIN, Math.floor(contextWindow * this.settings.fitRatio));
    const fitted = fitMessages({
      messages: req.messages,
      budget: fitBudget,
      keepRecent: this.settings.keepRecent,
      systemBlocks: req.system,
      tools: req.tools,
    });

    if (fitted.trimmedCount > 0 || fitted.droppedCount > 0) {
      req.messages.splice(0, req.messages.length, ...fitted.messages);
      req.session.row.meta.injectedTailDigests = [];
      req.session.row.meta.needsReanchor = true;
    }

    //M 4. 向 trace 发射本轮 tokensBefore -> tokensAfter 与 md5Hit 指标快照（旁听隔离不拦主循环）。
    this.emitTraceSafe({
      sessionId: req.session.row.id,
      eventName: 'context-fit/before-model',
      kind: 'context-fit',
      source: 'ContextFitService.beforeModel',
      facts: {
        model: req.model,
        step: req.session.row.steps,
        tokensBefore: fitted.tokensBefore,
        tokensAfter: fitted.tokensAfter,
        trimmedCount: fitted.trimmedCount,
        droppedCount: fitted.droppedCount,
        md5Hit,
        toolCount: req.tools.length,
      },
      snapshot: {
        model: req.model,
        contextWindow,
        fitBudget,
        tokensBefore: fitted.tokensBefore,
        tokensAfter: fitted.tokensAfter,
        trimmedCount: fitted.trimmedCount,
        droppedCount: fitted.droppedCount,
        md5Hit,
        sortedToolNames: sortedTools.map((tool) => tool.name),
      },
    });
  }

  /**
   * 安全发送 `trace/record` 通知事件（若接收方未挂载或发生异常绝不阻断上下文主流程）。
   * @param payload 快照事件载荷。
   */
  private emitTraceSafe(payload: TraceRecordPayload): void {
    try {
      this.ctx.emit('trace/record', payload);
    } catch (error: unknown) {
      const reason = sessionHelpers.getErrorSummary(error);
      console.warn(`[context-fit] 发送 trace/record 失败，已忽略：${reason}`);
    }
  }
}

/** mountContextFit 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountContextFitInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置（支持 `ratio`、`fitRatio`、`keepRecent`、`contextWindow`） */
}

/**
 * 幂等挂载 contextFit 提示词缓存与上下文压缩裁剪服务（已挂载时直接返回，防止与 agent-core 混配时重复挂钩）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountContextFit(input: MountContextFitInput): void {
  if (input.ctx.get('contextFit') !== undefined) return;

  const settings = parseContextFitConfig(input.rawConfig);
  new ContextFitService(input.ctx, settings);
}
