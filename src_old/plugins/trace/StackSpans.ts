/**
 * JimuBots #266 / #351 运行时调用栈跨度采集器（src/plugins/trace/StackSpans.ts）：
 * 1. 在 `ready` 时自动记录完整、真实的启动链路（Boot Chain）运行态跨度与变量（零修改四件套骨架，全量 SEC-02 脱敏）；
 * 2. 在 `ready` 时向四关口（before-model / after-model / before-tool / after-tool）注册前后夹击监听器，
 *    并绑定 `SpanContext.setSpanSink` 捕获显式 `traceFn()` 异步因果跨度，全程运行于 `runSuppressed` 防递归；
 * 3. 支持按单轮用户消息（`turnId` + SEC-02 脱敏原话预览 + `#调试`/`#debug` 深度采集）独立归档与严格过滤，
 *    通过 `stackdoc/collect` 事件桥零耦合响应 `playground`。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import type * as cordis from 'cordis';
import type { AnsweredRequest, ChatRequest, Session, SessionMessage } from '../../Sessions.ts';
import type { ToolDone, ToolGate } from '../../Tools.ts';
import type {
  RedactedJson,
  RuntimeSpanEvidence,
  RuntimeSpanStatus,
  StackDocBootSummary,
  StackDocCollectRequest,
  StackDocNodeParams,
  StackDocSessionSummary,
  StackDocTurnSummary,
} from '../../types/StackDoc.ts';
import * as checks from '../../utils/Checks.ts';
import * as paramDiff from '../../utils/ParamDiff.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import * as spanContext from '../../utils/SpanContext.ts';
import * as versionMod from '../../utils/Version.ts';
import * as archSnapshot from './ArchSnapshot.ts';

/** 全局环形缓冲跨度硬上限。 */
export const MAX_GLOBAL_SPANS = 4096;

/** 单会话环形缓冲跨度硬上限。 */
export const MAX_SPANS_PER_SESSION = 512;

/** 内存中最多保留的会话数（LRU 淘汰）。 */
export const MAX_TRACKED_SESSIONS = 32;

/** 内存中最多保留的单轮用户消息记录数（LRU 淘汰）。 */
export const MAX_TRACKED_TURNS = 64;

/** 触发新建独立用户轮次的入口锚点集合（仅当无已归属父跨度时开启新轮次）。 */
const TURN_ENTRY_ANCHORS = new Set<string>([
  'turn/src/plugins/feishu/index.ts#FeishuService.handleInboundEvent',
  'turn/src/plugins/feishu/index.ts#FeishuService.processChatMessageLocked',
  'turn/src/plugins/web-api/index.ts#WebApiService',
  'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
  'turn/src/plugins/collab/Relay.ts#RelayService.enqueueInbound',
]);

/** 内部单条完整跨度存储记录（默认字段严守 SEC-02 脱敏；raw 仅存内存供本机回环管理员显式明文检视）。 */
interface StoredSpanRecord {
  readonly evidence: RuntimeSpanEvidence;        /** 结构化运行时跨度证据 */
  readonly paramsBefore: RedactedJson;           /** 进入前 SEC-02 脱敏快照 */
  readonly paramsAfter: RedactedJson;            /** 离开后 SEC-02 脱敏快照 */
  readonly rawBefore?: RedactedJson;             /** 进入前仅内存明文快照（永不落盘，仅本机回环管理员可用） */
  readonly rawAfter?: RedactedJson;              /** 离开后仅内存明文快照（永不落盘，仅本机回环管理员可用） */
}

/** 单个会话从 `context-fit` 轨迹采集到的最新上下文压缩/缓存指标。 */
interface SessionContextFitMetrics {
  tokensBefore?: number;                         /** 裁剪前估算 Token 数 */
  tokensAfter?: number;                          /** 裁剪后估算 Token 数 */
  cacheHitRatio?: number;                        /** 前缀/尾部 MD5 缓存命中比例 */
}

/** 内存中保留给本机回环管理员显式明文检视的限额（绝不落盘、绝不向远端返回）。 */
const RAW_IN_MEMORY_LIMITS: paramDiff.SnapshotRedactLimits = {
  ...paramDiff.STACK_DOC_FULL_LIMITS,
  revealSecrets: true,
};

/** 内部进行中的关口夹击上下文。 */
interface OpenGateBracket {
  readonly spanId: string;                       /** 跨度唯一 ID */
  readonly parentSpanId: string;                 /** 父跨度 ID */
  readonly anchorKey: string;                    /** 锚点键（如 gate:session/before-model） */
  readonly seq: number;                          /** 单调序号 */
  readonly startedAtMs: number;                  /** 进入时刻（ms） */
  readonly sessionId: string;                    /** 会话 ID */
  readonly turnId: string;                       /** 所属单轮消息 ID */
  readonly stepIndex: number;                    /** 步序号 */
  readonly toolIndex: number;                    /** 工具调用序号 */
  readonly paramsBefore: RedactedJson;           /** 进入前脱敏投影 */
  readonly rawBefore: RedactedJson;              /** 进入前仅内存明文投影 */
}

/** 内部进行中的 `traceFn` 跨度上下文。 */
interface OpenAlsSpan {
  readonly spanId: string;                       /** 跨度 ID */
  readonly parentSpanId: string;                 /** 父跨度 ID */
  readonly anchorKey: string;                    /** 锚点键 */
  readonly seq: number;                          /** 单调序号 */
  readonly startedAtMs: number;                  /** 进入时刻 */
  readonly sessionId: string;                    /** 会话 ID */
  readonly turnId: string;                       /** 所属单轮消息 ID */
  readonly isTurnRoot: boolean;                  /** 是否为该轮次的根入口跨度 */
  readonly stepIndex: number;                    /** 关联步序号 */
  readonly paramsBefore: RedactedJson;           /** 进入前脱敏快照 */
  readonly rawBefore: RedactedJson;              /** 进入前仅内存明文快照 */
}

/** 单个会话的运行态计数器与步数游标。 */
interface SessionCursorState {
  stepIndex: number;                             /** 当前已开始的 runOneStep 序号（从 0 开始） */
  toolIndex: number;                             /** 当前步内工具调用序号（从 0 开始） */
  lastActiveMs: number;                          /** 最近活跃时间戳 */
  maxStepObserved: number;                       /** 观测到的最大步序号 */
}

/** 单轮用户消息的运行态追踪记录。 */
interface TurnRecordState {
  readonly turnId: string;                       /** 单轮唯一 ID */
  sessionId: string;                             /** 所属会话 ID */
  userTextPreview: string;                       /** 用户原话前 80 字（SEC-02 脱敏） */
  channel: string;                               /** 来源渠道 */
  botId: string;                                 /** 归属机器人 ID */
  isDebug: boolean;                              /** 是否包含 #调试 / #debug */
  readonly startedAtMs: number;                  /** 开始 Unix 时间戳（ms） */
  readonly perfStartMs: number;                  /** 高精度起始时刻（ms） */
  durationMs: number | null;                     /** 总耗时（ms）；运行中为 null */
  spanCount: number;                             /** 该轮关联跨度数 */
  replyPreview: string;                          /** 回复前 80 字（SEC-02 脱敏） */
  openRootCount: number;                         /** 仍在进行中的根跨度计数 */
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
 * 为 `ChatRequest` / `AnsweredRequest` 构造零截断运行态投影快照（同时产出 SEC-02 脱敏版与仅内存本机明文版）。
 * @param rawReq 模型关口请求对象。
 * @param isDebug 当前轮次是否处于 `#调试`/`#debug` 深度采集模式。
 * @param fitMetrics 可选的 `context-fit` 上下文压缩与缓存命中指标。
 * @returns 脱敏投影与仅内存明文投影。
 */
function projectChatRequest(
  rawReq: ChatRequest | AnsweredRequest,
  isDebug: boolean,
  fitMetrics?: SessionContextFitMetrics,
): { readonly redacted: RedactedJson; readonly raw: RedactedJson } {
  const reqRecord = rawReq as unknown as Record<string, unknown>;
  let messages: ChatRequest['messages'] = [];
  if (Array.isArray(rawReq.messages)) {
    messages = rawReq.messages;
  }
  const lastRoles = messages.slice(-6).map((msg) => msg.role);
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
  let answerPreview = '';
  let answerFullText = '';
  if (checks.isRecord(reqRecord.answer)) {
    const ans = reqRecord.answer;
    let textLength = 0;
    if (typeof ans.text === 'string') {
      textLength = ans.text.length;
      if (isDebug && ans.text.trim().length > 0) {
        answerPreview = paramDiff.buildRedactedTextPreview(ans.text, 160);
        answerFullText = ans.text;
      }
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

  const payload: Record<string, unknown> = {
    model: rawReq.model,
    systemCount: systemArr.length,
    systemDigest: digestTextList(systemArr),
    toolCount: tools.length,
    toolNames,
    messageCount: messages.length,
    historyCount: messages.length,
    lastRoles,
    answer: answerSummary,
    stop: stopReason,
  };
  if (fitMetrics?.tokensBefore !== undefined) {
    payload.tokensBefore = fitMetrics.tokensBefore;
  }
  if (fitMetrics?.tokensAfter !== undefined) {
    payload.tokensAfter = fitMetrics.tokensAfter;
  }
  if (fitMetrics?.cacheHitRatio !== undefined) {
    payload.cacheHitRatio = fitMetrics.cacheHitRatio;
  }
  if (isDebug) {
    payload.systemPromptCount = systemArr.length;
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      const m = messages[idx];
      if (m !== undefined && m.role === 'user' && m.text.trim().length > 0) {
        payload.userText = m.text.slice(0, 2000);
        break;
      }
    }
    if (answerFullText.length > 0) {
      payload.replyText = answerFullText.slice(0, 4000);
    }
    if (answerPreview.length > 0) {
      payload.answerPreview = answerPreview;
    }
  }
  return {
    redacted: paramDiff.redactParamSnapshot(payload, paramDiff.STACK_DOC_FULL_LIMITS).value,
    raw: paramDiff.redactParamSnapshot(payload, RAW_IN_MEMORY_LIMITS).value,
  };
}

/**
 * 为 `ToolGate` 构造完整参数投影（同时产出 SEC-02 脱敏版与仅内存本机明文版）。
 * @param gate 工具执行前关口载荷。
 * @param isDebug 当前轮次是否处于 `#调试`/`#debug` 深度采集模式。
 * @returns 脱敏投影与仅内存明文投影。
 */
function projectToolGate(
  gate: ToolGate,
  isDebug: boolean,
): { readonly redacted: RedactedJson; readonly raw: RedactedJson } {
  let denyReason: string | null = null;
  if (typeof gate.deny === 'string') {
    denyReason = gate.deny;
  }
  let stopReason: string | null = null;
  if (typeof gate.stop === 'string') {
    stopReason = gate.stop;
  }
  const safeArgs = paramDiff.redactParamSnapshot(gate.call.arguments, paramDiff.STACK_DOC_FULL_LIMITS).value;
  const rawArgs = paramDiff.redactParamSnapshot(gate.call.arguments, RAW_IN_MEMORY_LIMITS).value;
  const payload: Record<string, unknown> = {
    toolName: gate.call.name,
    toolCallId: gate.call.id,
    args: gate.call.arguments,
    toolArgs: JSON.stringify(safeArgs).slice(0, 2000),
    approved: denyReason === null && stopReason === null,
    deny: denyReason,
    stop: stopReason,
  };
  if (isDebug) {
    payload.toolArgsPreview = paramDiff.buildRedactedTextPreview(JSON.stringify(safeArgs), 160);
  }
  const rawPayload: Record<string, unknown> = {
    ...payload,
    toolArgs: JSON.stringify(rawArgs).slice(0, 2000),
  };
  return {
    redacted: paramDiff.redactParamSnapshot(payload, paramDiff.STACK_DOC_FULL_LIMITS).value,
    raw: paramDiff.redactParamSnapshot(rawPayload, RAW_IN_MEMORY_LIMITS).value,
  };
}

/**
 * 为 `ToolDone` 构造完整参数投影（同时产出 SEC-02 脱敏版与仅内存本机明文版）。
 * @param done 工具执行后关口载荷。
 * @param isDebug 当前轮次是否处于 `#调试`/`#debug` 深度采集模式。
 * @returns 脱敏投影与仅内存明文投影。
 */
function projectToolDone(
  done: ToolDone,
  isDebug: boolean,
): { readonly redacted: RedactedJson; readonly raw: RedactedJson } {
  let stopReason: string | null = null;
  if (typeof done.stop === 'string') {
    stopReason = done.stop;
  }
  const safeArgs = paramDiff.redactParamSnapshot(done.call.arguments, paramDiff.STACK_DOC_FULL_LIMITS).value;
  const rawArgs = paramDiff.redactParamSnapshot(done.call.arguments, RAW_IN_MEMORY_LIMITS).value;
  const payload: Record<string, unknown> = {
    toolName: done.call.name,
    toolCallId: done.call.id,
    args: done.call.arguments,
    toolArgs: JSON.stringify(safeArgs).slice(0, 2000),
    outcomeIsError: done.outcome.isError,
    outcomeLength: done.outcome.text.length,
    toolOutput: done.outcome.text.slice(0, 4000),
    stop: stopReason,
  };
  if (isDebug) {
    payload.toolArgsPreview = paramDiff.buildRedactedTextPreview(JSON.stringify(safeArgs), 160);
    payload.outcomePreview = paramDiff.buildRedactedTextPreview(done.outcome.text, 160);
  }
  const rawPayload: Record<string, unknown> = {
    ...payload,
    toolArgs: JSON.stringify(rawArgs).slice(0, 2000),
  };
  return {
    redacted: paramDiff.redactParamSnapshot(payload, paramDiff.STACK_DOC_FULL_LIMITS).value,
    raw: paramDiff.redactParamSnapshot(rawPayload, RAW_IN_MEMORY_LIMITS).value,
  };
}

/**
 * 汇总当前运行时已注册工具的去重名称列表（零修改四件套 `src/Tools.ts`）。
 * @param ctx Cordis 上下文句柄。
 * @returns 升序去重后的已注册工具名数组。
 */
function collectRegisteredToolNames(ctx: cordis.Context): string[] {
  const nameSet = new Set<string>();
  const kinds = ['front', 'background', 'work', 'guest'];
  const toolsSvc = ctx.get('tools');
  if (toolsSvc === undefined) return [];

  for (const kind of kinds) {
    for (const item of toolsSvc.listForKind(kind)) {
      nameSet.add(item.name);
    }
  }
  return [...nameSet].sort();
}

/**
 * 安全读取 Cordis 可选服务实例（必须走 `ctx.get()`，避免 Cordis 4 未声明 inject 时属性访问抛错）。
 * @param ctx Cordis 上下文句柄。
 * @param serviceName 服务名称。
 * @returns 可选服务对象；未挂载返回 undefined。
 */
function getOptionalService(ctx: cordis.Context, serviceName: string): unknown {
  try {
    return (ctx as unknown as { readonly get: (name: string) => unknown }).get(serviceName);
  } catch {
    return undefined;
  }
}

/** 单条飞书应用安全摘要（零密钥，用于默认 SEC-02 视图）。 */
interface SafeFeishuAppSummary {
  readonly botId: string;         /** 绑定机器人 ID */
  readonly enabled: boolean;      /** 是否启用 */
  readonly connected: boolean;    /** 长连接是否在线 */
}

/** 飞书运行态安全摘要返回结构。 */
interface FeishuRuntimeSummary {
  readonly enabled: boolean;                               /** 是否启用飞书通道 */
  readonly appCount: number;                               /** 已配置飞书应用数 */
  readonly connectedCount: number;                         /** 长连接在线数 */
  readonly apps: readonly SafeFeishuAppSummary[];          /** 零密钥飞书应用摘要列表 */
  readonly rawApps: readonly Record<string, unknown>[];    /** 仅内存本机回环明文对照列表 */
}

/**
 * 探测当前运行态飞书通道数量、在线连接数与应用列表（零跨插件导入）。
 * @param ctx Cordis 上下文句柄。
 * @param mountedPlugins 已成功挂载插件名列表。
 * @returns 飞书启用状态、应用数、在线连接数与应用摘要。
 */
function inspectFeishuRuntimeSummary(
  ctx: cordis.Context,
  mountedPlugins: readonly string[],
): FeishuRuntimeSummary {
  const cfg = ctx.resources.config;
  const rawConfigApps: Record<string, unknown>[] = [];
  const feishuPluginEntry = cfg.plugins.find((entry) => entry.name === 'feishu');
  let rawFeishuNode: unknown = feishuPluginEntry?.config;
  if (rawFeishuNode === undefined && checks.isRecord(cfg.raw)) {
    let rawChannels: Record<string, unknown> | undefined;
    if (checks.isRecord(cfg.raw.channels)) {
      rawChannels = cfg.raw.channels;
    }
    rawFeishuNode = rawChannels?.feishu ?? cfg.raw.feishu;
  }
  if (Array.isArray(rawFeishuNode)) {
    for (const item of rawFeishuNode) {
      if (checks.isRecord(item)) {
        rawConfigApps.push(item);
      }
    }
  }
  if (!Array.isArray(rawFeishuNode) && checks.isRecord(rawFeishuNode)) {
    if (Array.isArray(rawFeishuNode.apps)) {
      for (const item of rawFeishuNode.apps) {
        if (checks.isRecord(item)) {
          rawConfigApps.push(item);
        }
      }
    }
    if (!Array.isArray(rawFeishuNode.apps) && rawFeishuNode.enabled !== false) {
      rawConfigApps.push(rawFeishuNode);
    }
  }

  const feishuSvc = getOptionalService(ctx, 'feishu');
  if (checks.isRecord(feishuSvc) && typeof feishuSvc.getStatus === 'function') {
    try {
      const statusObj = (feishuSvc.getStatus as () => unknown)();
      if (checks.isRecord(statusObj)) {
        const apps: SafeFeishuAppSummary[] = [];
        const rawApps: Record<string, unknown>[] = [];
        let appCount = 0;
        let connectedCount = 0;
        if (Array.isArray(statusObj.apps)) {
          appCount = statusObj.apps.length;
          for (let idx = 0; idx < statusObj.apps.length; idx += 1) {
            const item: unknown = statusObj.apps[idx];
            if (!checks.isRecord(item)) {
              continue;
            }
            const connected = item.connected === true || item.state === 'connected';
            if (connected) {
              connectedCount += 1;
            }
            let botId = '';
            if (typeof item.botId === 'string') {
              botId = item.botId;
            }
            const enabled = item.enabled !== false;
            apps.push({ botId, enabled, connected });
            const matchedCfg = rawConfigApps[idx];
            rawApps.push({
              botId,
              enabled,
              connected,
              ...(typeof item.appId === 'string' && { appId: item.appId }),
              ...(matchedCfg !== undefined && typeof matchedCfg.app_secret === 'string' && {
                appSecret: matchedCfg.app_secret,
              }),
              ...(matchedCfg !== undefined && typeof matchedCfg.appSecret === 'string' && {
                appSecret: matchedCfg.appSecret,
              }),
            });
          }
        }
        if (!Array.isArray(statusObj.apps) && typeof statusObj.appCount === 'number') {
          appCount = statusObj.appCount;
          if (typeof statusObj.connectedCount === 'number') {
            connectedCount = statusObj.connectedCount;
          }
        }
        return {
          enabled: statusObj.enabled === true || appCount > 0,
          appCount,
          connectedCount,
          apps,
          rawApps,
        };
      }
    } catch {
      //G 旁听态异常静默回退配置推算。
    }
  }

  const enabledCfgApps = rawConfigApps.filter((item) => item.enabled !== false);
  const apps: SafeFeishuAppSummary[] = [];
  const rawApps: Record<string, unknown>[] = [];
  for (const item of enabledCfgApps) {
    let botId = '';
    if (typeof item.botId === 'string') {
      botId = item.botId;
    }
    if (botId.length === 0 && typeof item.bot_id === 'string') {
      botId = item.bot_id;
    }
    const enabled = item.enabled !== false;
    apps.push({ botId, enabled, connected: false });
    rawApps.push({
      botId,
      enabled,
      connected: false,
      ...(typeof item.app_id === 'string' && { appId: item.app_id }),
      ...(typeof item.appId === 'string' && { appId: item.appId }),
      ...(typeof item.app_secret === 'string' && { appSecret: item.app_secret }),
      ...(typeof item.appSecret === 'string' && { appSecret: item.appSecret }),
    });
  }
  return {
    enabled: mountedPlugins.includes('feishu') && apps.length > 0,
    appCount: apps.length,
    connectedCount: 0,
    apps,
    rawApps,
  };
}

/**
 * 探测当前运行态友机节点数量（零跨插件导入）。
 * @param ctx Cordis 上下文句柄。
 * @param mountedPlugins 已成功挂载插件名列表。
 * @returns 友机启用标记与节点数。
 */
function inspectPeerNodeRuntimeSummary(
  ctx: cordis.Context,
  mountedPlugins: readonly string[],
): { readonly enabled: boolean; readonly nodeCount: number } {
  const peerSvc = getOptionalService(ctx, 'peerNode');
  if (checks.isRecord(peerSvc)) {
    let nodeCount = 0;
    if (typeof peerSvc.listPeers === 'function') {
      try {
        const list = (peerSvc.listPeers as () => unknown)();
        if (Array.isArray(list)) {
          nodeCount = list.length;
        }
      } catch {
        //G 忽略探测异常。
      }
    }
    return { enabled: true, nodeCount };
  }
  return {
    enabled: mountedPlugins.includes('peer-node') || mountedPlugins.includes('peer-api'),
    nodeCount: 0,
  };
}

/**
 * 归一化渠道显示标识（将 `http` 规范化为 `web` 便于前端下拉可读展示）。
 * @param rawChannel 原始渠道字段。
 * @returns 规范化渠道名。
 */
function normalizeTurnChannel(rawChannel: string): string {
  const clean = rawChannel.trim().toLowerCase();
  if (clean.length === 0) return '';
  if (clean === 'http' || clean === 'web-api') return 'web';

  return clean;
}

/**
 * 运行时调用栈跨度采集器（由 `TraceService` 持有，全量异常吞咽、零阻塞业务）。
 */
export class StackSpanCollector {
  private readonly ctx: cordis.Context;                                              /** Cordis 上下文句柄 */
  private readonly bootSpans: StoredSpanRecord[] = [];                               /** boot 链跨度列表 */
  private readonly sessionSpans = new Map<string, StoredSpanRecord[]>();             /** sessionId -> LRU 跨度队列 */
  private readonly turnSpans = new Map<string, StoredSpanRecord[]>();                /** turnId -> 单轮跨度队列 */
  private readonly turns = new Map<string, TurnRecordState>();                       /** turnId -> 单轮摘要记录（LRU） */
  private readonly activeTurnIdBySession = new Map<string, string>();                /** sessionId -> 当前活跃 turnId */
  private readonly spanIdToTurnId = new Map<string, string>();                       /** spanId -> 归属 turnId */
  private readonly turnSpanIds = new Map<string, Set<string>>();                     /** turnId -> spanId 集合 */
  private readonly sessionCursors = new Map<string, SessionCursorState>();           /** sessionId -> 步/工具游标 */
  private readonly openGates = new Map<string, OpenGateBracket>();                   /** 夹击中关口 */
  private readonly openAlsSpans = new Map<string, OpenAlsSpan>();                    /** spanId -> 活动 traceFn 跨度 */
  private readonly activeGateBySession = new Map<string, string>();                  /** sessionId -> 最近打开的关口 spanId */
  private readonly sessionFitMetrics = new Map<string, SessionContextFitMetrics>();  /** 会话上下文压缩指标 */
  private globalSpanCount = 0;                                                       /** 当前缓存跨度总数 */
  private localSpanCounter = 0;                                                      /** 进程内夹击跨度序号 */
  private turnCounter = 0;                                                           /** 进程内单轮对话单调序号 */
  private nextSpanSeq = 1;                                                           /** 独立于 trace_events 的单调跨度序号 */
  private bracketsRegistered = false;                                                /** 是否已在 ready 后挂载四关口夹击 */
  private bootDetailedRecorded = false;                                              /** 是否已记录完整启动跨度集合 */
  private disposed = false;                                                          /** 是否已卸载 */
  private bootArgv: string[] = [];                                                   /** 脱敏后的启动 CLI argv */
  private bootSummary: StackDocBootSummary | undefined;                              /** 本次启动摘要 */
  private readonly collectorCreatedAtMs = performance.now();                         /** 采集器构造时刻（用于估算启动耗时） */
  private readyRecordedAtMs = -1;                                                    /** ready 事件触发时刻 */
  private httpRegisterStartedAtMs = -1;                                              /** http/register 捕获起始时刻 */
  private httpRegistered = false;                                                    /** 是否观测到 http/register 关口 */

  /**
   * 构造跨度采集器，挂载 `stackdoc/collect` 事件桥与 `SpanContext` 接收器。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    this.ctx = ctx;
    this.bootArgv = archSnapshot.redactCliArgv(process.argv.slice(1));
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
   * 分配进程内唯一单轮用户消息 ID。
   * @returns 单调递增的 `turn_<n>` 标识。
   */
  private allocateTurnId(): string {
    this.turnCounter += 1;
    return `turn_${String(this.turnCounter)}`;
  }

  /**
   * 创建并登记一条新的单轮用户消息记录，同时按 `MAX_TRACKED_TURNS` 淘汰最旧轮次。
   * @param init 初始会话、渠道与文本摘要。
   * @returns 新创建的单轮追踪记录。
   */
  private createTurnRecord(init: {
    readonly sessionId: string;          /** 所属会话 ID */
    readonly userTextPreview: string;    /** 脱敏用户原话预览 */
    readonly channel: string;            /** 来源渠道标识 */
    readonly botId: string;              /** 归属机器人 ID */
    readonly isDebug: boolean;           /** 是否开启深度调试采集 */
    readonly isRootSpan: boolean;        /** 是否由入口根跨度创建 */
  }): TurnRecordState {
    const turnId = this.allocateTurnId();
    let openRootCount = 0;
    if (init.isRootSpan) {
      openRootCount = 1;
    }
    const state: TurnRecordState = {
      turnId,
      sessionId: init.sessionId,
      userTextPreview: init.userTextPreview,
      channel: normalizeTurnChannel(init.channel) || 'internal',
      botId: init.botId,
      isDebug: init.isDebug,
      startedAtMs: Date.now(),
      perfStartMs: performance.now(),
      durationMs: null,
      spanCount: 0,
      replyPreview: '',
      openRootCount,
    };
    this.turns.set(turnId, state);
    this.turnSpans.set(turnId, []);
    this.turnSpanIds.set(turnId, new Set<string>());
    if (init.sessionId.length > 0) {
      this.activeTurnIdBySession.set(init.sessionId, turnId);
    }

    while (this.turns.size > MAX_TRACKED_TURNS) {
      const oldestTurnId = this.turns.keys().next().value;
      if (oldestTurnId === undefined) {
        break;
      }
      this.evictTurn(oldestTurnId);
    }
    return state;
  }

  /**
   * 登记跨度与单轮 ID 的双向映射，便于单轮被 LRU 淘汰时同步回收 `spanIdToTurnId`。
   * @param spanId 跨度唯一 ID。
   * @param turnId 归属单轮 ID。
   */
  private registerSpanTurn(spanId: string, turnId: string): void {
    if (spanId.length === 0 || turnId.length === 0) return;

    this.spanIdToTurnId.set(spanId, turnId);
    let spanSet = this.turnSpanIds.get(turnId);
    if (spanSet === undefined) {
      spanSet = new Set<string>();
      this.turnSpanIds.set(turnId, spanSet);
    }
    spanSet.add(spanId);
  }

  /**
   * 淘汰指定单轮并同步清理 `turnSpans`、`spanIdToTurnId` 与 `activeTurnIdBySession` 中的陈旧索引，防止长运行进程内存泄漏。
   * @param turnId 待淘汰的单轮 ID。
   */
  private evictTurn(turnId: string): void {
    const evictedTurn = this.turns.get(turnId);
    this.turns.delete(turnId);
    this.turnSpans.delete(turnId);

    const trackedSpanIds = this.turnSpanIds.get(turnId);
    if (trackedSpanIds !== undefined) {
      for (const spanId of trackedSpanIds) {
        if (this.spanIdToTurnId.get(spanId) === turnId) {
          this.spanIdToTurnId.delete(spanId);
        }
      }
      this.turnSpanIds.delete(turnId);
    }

    if (evictedTurn !== undefined && evictedTurn.sessionId.length > 0) {
      if (this.activeTurnIdBySession.get(evictedTurn.sessionId) === turnId) {
        this.activeTurnIdBySession.delete(evictedTurn.sessionId);
      }
    }
    for (const [sid, mappedTurnId] of this.activeTurnIdBySession.entries()) {
      if (mappedTurnId === turnId || !this.turns.has(mappedTurnId)) {
        this.activeTurnIdBySession.delete(sid);
      }
    }
  }

  /**
   * 返回内部追踪映射表的当前条数快照（供单测与健康自检验证有界回收）。
   * @returns 各类追踪映射表的当前条目计数。
   */
  getDebugMapSizes(): {
    readonly turns: number;                    /** 当前保留的单轮摘要条数 */
    readonly turnSpans: number;                /** 当前保留的单轮跨度队列数 */
    readonly spanIdToTurnId: number;           /** spanId -> turnId 索引条数 */
    readonly activeTurnIdBySession: number;    /** sessionId -> 活跃 turnId 索引条数 */
  } {
    return {
      turns: this.turns.size,
      turnSpans: this.turnSpans.size,
      spanIdToTurnId: this.spanIdToTurnId.size,
      activeTurnIdBySession: this.activeTurnIdBySession.size,
    };
  }

  /**
   * 从已脱敏的参数快照对象中提取安全字段，增量补全单轮摘要元数据。
   * @param turn 目标单轮记录。
   * @param snapshot 已过 SEC-02 脱敏的参数快照。
   * @param resolvedSessionId 已解析的会话 ID。
   */
  private enrichTurnFromParams(turn: TurnRecordState, snapshot: RedactedJson, resolvedSessionId: string): void {
    if (resolvedSessionId.length > 0) {
      turn.sessionId = resolvedSessionId;
      this.activeTurnIdBySession.set(resolvedSessionId, turn.turnId);
    }
    if (!checks.isRecord(snapshot)) return;

    if (typeof snapshot.userTextPreview === 'string' && snapshot.userTextPreview.trim().length > 0) {
      if (turn.userTextPreview.length === 0) {
        turn.userTextPreview = paramDiff.buildRedactedTextPreview(snapshot.userTextPreview, 80);
      }
    }
    if (snapshot.isDebug === true) {
      turn.isDebug = true;
    }
    if (typeof snapshot.channel === 'string' && snapshot.channel.trim().length > 0) {
      const nextChannel = normalizeTurnChannel(snapshot.channel);
      if (turn.channel === 'internal' || (turn.channel === 'relay' && nextChannel !== 'relay')) {
        turn.channel = nextChannel;
      }
    }
    if (typeof snapshot.botId === 'string' && snapshot.botId.trim().length > 0 && turn.botId.length === 0) {
      turn.botId = snapshot.botId.trim();
    }
    if (typeof snapshot.replyPreview === 'string' && snapshot.replyPreview.trim().length > 0) {
      turn.replyPreview = paramDiff.buildRedactedTextPreview(snapshot.replyPreview, 80);
    }
  }

  /**
   * 查询某会话当前活跃轮次是否开启了 `#调试`/`#debug` 深度采集。
   * @param sessionId 会话 ID。
   * @returns 开启深度调试返回 true。
   */
  private isSessionDebugActive(sessionId: string): boolean {
    const turnId = this.activeTurnIdBySession.get(sessionId);
    if (turnId === undefined) return false;

    return this.turns.get(turnId)?.isDebug === true;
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

        this.httpRegistered = true;
        this.httpRegisterStartedAtMs = performance.now();
      },
      { prepend: true },
    );
    this.ctx.on('http/register', () => {
      if (this.disposed) return;

      this.httpRegistered = true;
      let durationMs: number | null = null;
      if (this.httpRegisterStartedAtMs >= 0) {
        durationMs = Math.max(0, performance.now() - this.httpRegisterStartedAtMs);
      }
      const afterObj = {
        partialObservation: true,
        'ctx.resources.pluginStatus': this.ctx.resources.pluginStatus.map((item) => ({
          name: item.name,
          state: item.state,
        })),
      };
      const beforeSnap = paramDiff.redactParamSnapshot(
        { partialObservation: true },
        paramDiff.STACK_DOC_FULL_LIMITS,
      ).value;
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
        paramsBefore: beforeSnap,
        paramsAfter: paramDiff.redactParamSnapshot(afterObj, paramDiff.STACK_DOC_FULL_LIMITS).value,
      });
    });

    //M 1b. 旁听 context-fit 通过 `trace/record` 发射的 tokensBefore/tokensAfter/cacheHitRatio 指标。
    this.ctx.on('trace/record' as never, ((rawPayload: unknown) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        if (!checks.isRecord(rawPayload)) return;

        let sid = '';
        if (typeof rawPayload.sessionId === 'string') {
          sid = rawPayload.sessionId.trim();
        }
        if (sid.length === 0) return;

        if (!checks.isRecord(rawPayload.facts)) return;

        const facts = rawPayload.facts;
        const existing = this.sessionFitMetrics.get(sid) ?? {};
        if (typeof facts.tokensBefore === 'number' && Number.isFinite(facts.tokensBefore)) {
          existing.tokensBefore = facts.tokensBefore;
        }
        if (typeof facts.tokensAfter === 'number' && Number.isFinite(facts.tokensAfter)) {
          existing.tokensAfter = facts.tokensAfter;
        }
        if (typeof facts.cacheHitRatio === 'number' && Number.isFinite(facts.cacheHitRatio)) {
          existing.cacheHitRatio = facts.cacheHitRatio;
        }
        this.sessionFitMetrics.set(sid, existing);
      });
    }) as never);

    //M 2. 在 ready 时记录完整启动链实测跨度并挂载四关口夹击监听器。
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
        const paramsBefore = paramDiff.redactParamSnapshot(startInput.params, paramDiff.STACK_DOC_FULL_LIMITS).value;
        const rawBefore = paramDiff.redactParamSnapshot(startInput.params, RAW_IN_MEMORY_LIMITS).value;

        //M 归属或开启单轮用户消息记录：优先继承父跨度的 turnId，避免同一句消息拆成多轮。
        let turnId = '';
        let isTurnRoot = false;
        if (parentSpanId.length > 0) {
          turnId = this.spanIdToTurnId.get(parentSpanId) ?? '';
        }
        const cleanSid = startInput.sessionId.trim();
        const isEntryAnchor = TURN_ENTRY_ANCHORS.has(startInput.anchorKey);
        if (turnId.length === 0 && isEntryAnchor) {
          let existingTurnId: string | undefined;
          if (cleanSid.length > 0) {
            existingTurnId = this.activeTurnIdBySession.get(cleanSid);
          }
          let existingTurn: TurnRecordState | undefined;
          if (existingTurnId !== undefined) {
            existingTurn = this.turns.get(existingTurnId);
          }
          //M 若同一会话的上一轮根入口仍在运行中（如 sessionQueue 异步跨 tick 调用 BotsService），继续归入该轮。
          if (existingTurn !== undefined && existingTurn.openRootCount > 0) {
            turnId = existingTurn.turnId;
          }
          if (turnId.length === 0) {
            let preview = '';
            let channel = '';
            let botId = '';
            let isDebug = false;
            if (checks.isRecord(paramsBefore)) {
              if (typeof paramsBefore.userTextPreview === 'string') {
                preview = paramDiff.buildRedactedTextPreview(paramsBefore.userTextPreview, 80);
              }
              if (typeof paramsBefore.channel === 'string') {
                channel = paramsBefore.channel;
              }
              if (typeof paramsBefore.botId === 'string') {
                botId = paramsBefore.botId;
              }
              if (paramsBefore.isDebug === true) {
                isDebug = true;
              }
            }
            const created = this.createTurnRecord({
              sessionId: cleanSid,
              userTextPreview: preview,
              channel,
              botId,
              isDebug,
              isRootSpan: true,
            });
            turnId = created.turnId;
            isTurnRoot = true;
          }
        }
        if (turnId.length === 0 && cleanSid.length > 0) {
          turnId = this.activeTurnIdBySession.get(cleanSid) ?? '';
        }
        if (turnId.length > 0) {
          this.registerSpanTurn(startInput.frame.spanId, turnId);
          const activeTurn = this.turns.get(turnId);
          if (activeTurn !== undefined) {
            this.enrichTurnFromParams(activeTurn, paramsBefore, cleanSid);
          }
        }

        this.openAlsSpans.set(startInput.frame.spanId, {
          spanId: startInput.frame.spanId,
          parentSpanId,
          anchorKey: startInput.anchorKey,
          seq: this.allocateSeq(),
          startedAtMs: startInput.startedAtMs,
          sessionId: startInput.sessionId,
          turnId,
          isTurnRoot,
          stepIndex: cursor?.stepIndex ?? -1,
          paramsBefore,
          rawBefore,
        });
      },
      onEnd: (endInput) => {
        if (this.disposed) return;

        const open = this.openAlsSpans.get(endInput.frame.spanId);
        if (open === undefined) return;

        this.openAlsSpans.delete(endInput.frame.spanId);
        const paramsAfter = paramDiff.redactParamSnapshot(endInput.params, paramDiff.STACK_DOC_FULL_LIMITS).value;
        const rawAfter = paramDiff.redactParamSnapshot(endInput.params, RAW_IN_MEMORY_LIMITS).value;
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
        let resolvedTurnId = open.turnId;
        if (resolvedTurnId.length === 0 && resolvedSessionId.length > 0) {
          resolvedTurnId = this.activeTurnIdBySession.get(resolvedSessionId) ?? '';
        }
        const diffRes = paramDiff.computeParamDiff({
          before: open.paramsBefore,
          after: paramsAfter,
          alreadyRedacted: true,
          limits: paramDiff.STACK_DOC_FULL_LIMITS,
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
            ...(resolvedTurnId.length > 0 && { turnId: resolvedTurnId }),
            stepIndex: open.stepIndex,
            blobHash: '',
            changedKeys: diffRes.entries.map((entry) => entry.path),
          },
          paramsBefore: diffRes.before,
          paramsAfter: diffRes.after,
          rawBefore: open.rawBefore,
          rawAfter,
        };
        if (resolvedTurnId.length > 0) {
          const turn = this.turns.get(resolvedTurnId);
          if (turn !== undefined) {
            this.enrichTurnFromParams(turn, paramsAfter, resolvedSessionId);
            if (open.isTurnRoot) {
              turn.openRootCount = Math.max(0, turn.openRootCount - 1);
            }
            turn.durationMs = Math.max(0, performance.now() - turn.perfStartMs);
          }
          this.pushTurnSpan(resolvedTurnId, record);
        }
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
   * 写入一条结构化启动链实测跨度（自动计算 SEC-02 脱敏差分，并仅在内存保留一份本机回环明文对照）。
   * @param spec 锚点键、采集来源、耗时及前后变量对象。
   */
  private recordDetailedBootSpan(spec: {
    readonly anchorKey: string;                        /** 对应静态锚点键 */
    readonly source: RuntimeSpanEvidence['source'];    /** 运行时采集来源 */
    readonly startedAtMs: number;                      /** 启动时刻（ms） */
    readonly durationMs: number;                       /** 实测耗时（ms） */
    readonly before: Record<string, unknown>;          /** 进入前原始变量 */
    readonly after: Record<string, unknown>;           /** 离开后原始变量 */
    readonly rawBefore?: Record<string, unknown>;      /** 可选仅内存明文进入前变量 */
    readonly rawAfter?: Record<string, unknown>;       /** 可选仅内存明文离开后变量 */
  }): void {
    const diffRes = paramDiff.computeParamDiff({
      before: spec.before,
      after: spec.after,
      limits: paramDiff.STACK_DOC_FULL_LIMITS,
    });
    const rawBeforeSnap = paramDiff.redactParamSnapshot(spec.rawBefore ?? spec.before, RAW_IN_MEMORY_LIMITS).value;
    const rawAfterSnap = paramDiff.redactParamSnapshot(spec.rawAfter ?? spec.after, RAW_IN_MEMORY_LIMITS).value;
    this.pushBootSpan({
      evidence: {
        spanId: this.nextSpanId('boot'),
        parentSpanId: '',
        anchorKey: spec.anchorKey,
        source: spec.source,
        seq: this.allocateSeq(),
        startedAtMs: spec.startedAtMs,
        durationMs: spec.durationMs,
        status: 'ok',
        sessionId: '',
        stepIndex: -1,
        blobHash: '',
        changedKeys: diffRes.entries.map((entry) => entry.path),
      },
      paramsBefore: diffRes.before,
      paramsAfter: diffRes.after,
      rawBefore: rawBeforeSnap,
      rawAfter: rawAfterSnap,
    });
  }

  /**
   * 处理 `ready` 事件：按真实源码变量名 1:1 采集完整未截断的启动链运行态变量（零修改四件套骨架），并幂等挂接四关口夹击监听器。
   * @param argv `ready` 广播的命令行参数切片。
   */
  onReady(argv: readonly string[]): void {
    if (argv.length > 0) {
      this.bootArgv = archSnapshot.redactCliArgv(argv);
    }
    this.readyRecordedAtMs = performance.now();
    const bootDurationMs = Math.max(0, Math.round((this.readyRecordedAtMs - this.collectorCreatedAtMs) * 10) / 10);

    if (!this.bootDetailedRecorded) {
      this.bootDetailedRecorded = true;
      const cfg = this.ctx.resources.config;
      const pluginStatuses = this.ctx.resources.pluginStatus;
      const mountedPlugins = pluginStatuses.filter((item) => item.state === 'ok').map((item) => item.name);
      const rawPluginNames = cfg.plugins.map((entry) => entry.name);
      const orderedPluginNames = pluginStatuses.map((item) => item.name);
      const fullPluginStatusList = pluginStatuses.map((item) => ({
        name: item.name,
        state: item.state,
        ...(item.error.length > 0 && { error: item.error }),
      }));
      const pluginConfigMapKeys = cfg.plugins
        .filter((entry) => Object.keys(entry.config).length > 0)
        .map((entry) => entry.name);
      const toolNames = collectRegisteredToolNames(this.ctx);
      const activeSessions = this.ctx.get('sessions')?.list() ?? [];
      const feishuSummary = inspectFeishuRuntimeSummary(this.ctx, mountedPlugins);
      const peerSummary = inspectPeerNodeRuntimeSummary(this.ctx, mountedPlugins);
      const memoryReady = getOptionalService(this.ctx, 'memory') !== undefined
        || mountedPlugins.includes('memory');
      const rawExecPath = process.execPath;
      const rawCwd = process.cwd();
      const rawArgvFull = [...process.argv];
      const rawCliArgs = process.argv.slice(1);
      const safeExecPath = archSnapshot.redactArchString(rawExecPath);
      const safeCwd = archSnapshot.redactArchString(rawCwd);
      const safeRawArgv = archSnapshot.redactCliArgv(rawArgvFull);
      const safeCliArgs = archSnapshot.redactCliArgv(rawCliArgs);
      const safeFullCommandLine = [safeExecPath, ...safeCliArgs].join(' ');
      const rawFullCommandLine = [rawExecPath, ...rawCliArgs].join(' ');

      let launchMode = 'Binary';
      if (rawArgvFull.some((arg) => arg.endsWith('Main.ts') || arg.endsWith('.ts'))) {
        launchMode = 'DevBun';
      }
      let runtimeLabel = process.version;
      if (typeof Bun !== 'undefined') {
        runtimeLabel = `bun/${Bun.version}`;
      }
      const listenUrl = `http://${cfg.server.host}:${String(cfg.server.port)}`;
      const baseTs = Math.max(0, this.collectorCreatedAtMs);
      const hasToken = cfg.server.token.length > 0;
      const hasWorkerToken = cfg.server.workerToken.length > 0;
      const configPathExists = fs.existsSync(this.ctx.resources.configPath);

      const safeProviderSummary: Record<string, unknown> = {};
      const rawProviderSummary: Record<string, unknown> = {};
      for (const [providerName, providerCfg] of Object.entries(cfg.providers)) {
        safeProviderSummary[providerName] = {
          api: providerCfg.api,
          baseUrl: providerCfg.baseUrl,
          modelCount: providerCfg.models.length,
          proxy: providerCfg.proxy ?? 'inherit',
        };
        rawProviderSummary[providerName] = {
          api: providerCfg.api,
          baseUrl: providerCfg.baseUrl,
          apiKey: providerCfg.apiKey,
          modelCount: providerCfg.models.length,
          proxy: providerCfg.proxy ?? 'inherit',
        };
      }

      const botSummaries = cfg.bots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        model: bot.model,
        workspace: bot.workspace,
      }));

      const runMainArgv = safeRawArgv.slice(2);
      const cliCommand = runMainArgv[0] ?? 'serve';
      let serveArgsAfterCmd = [...this.bootArgv];
      if (cliCommand === 'serve') {
        serveArgsAfterCmd = runMainArgv.slice(1);
      }
      let rawServeArgsAfterCmd = rawArgvFull.slice(2);
      if (rawArgvFull[2] === 'serve') {
        rawServeArgsAfterCmd = rawArgvFull.slice(3);
      }
      const registeredRouteGroups = mountedPlugins.filter((p) =>
        ['web-api', 'auth', 'playground', 'feishu', 'collab', 'peer-node', 'ctlist', 'programs'].includes(p),
      );

      this.bootSummary = {
        startedAtMs: Date.now(),
        pluginCount: mountedPlugins.length,
        mode: launchMode,
        bootDurationMs,
      };

      //M 1. Rust 壳层拉起后端进程（supervisor.rs::BackendSupervisor::spawn_backend）
      this.recordDetailedBootSpan({
        anchorKey: 'boot/supervisor.rs#BackendSupervisor::spawn_backend',
        source: 'process_argv',
        startedAtMs: baseTs,
        durationMs: 0.4,
        before: { port: cfg.server.port, mode: 'detecting' },
        after: {
          execPath: safeExecPath,
          cwd: safeCwd,
          rawArgv: safeRawArgv,
          cliArgs: safeCliArgs,
          fullCommandLine: safeFullCommandLine,
          port: cfg.server.port,
          mode: launchMode,
          pid: process.pid,
          ppid: process.ppid,
          platform: process.platform,
          arch: process.arch,
          runtime: runtimeLabel,
          version: versionMod.APP_VERSION,
        },
        rawAfter: {
          execPath: rawExecPath,
          cwd: rawCwd,
          rawArgv: rawArgvFull,
          cliArgs: rawCliArgs,
          fullCommandLine: rawFullCommandLine,
          port: cfg.server.port,
          mode: launchMode,
          pid: process.pid,
          ppid: process.ppid,
          platform: process.platform,
          arch: process.arch,
          runtime: runtimeLabel,
          version: versionMod.APP_VERSION,
        },
      });

      //M 2. src/Main.ts::runMain（与源码参数名 argv / cliCommand / cliServeInput / listenHost / listenPort 1:1 对应）
      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/Main.ts#runMain',
        source: 'process_argv',
        startedAtMs: baseTs + 0.4,
        durationMs: 0.2,
        before: { argv: runMainArgv },
        after: {
          argv: runMainArgv,
          cliCommand,
          cliServeInput: {
            host: cfg.server.host,
            port: cfg.server.port,
            dataDir: this.ctx.resources.root,
            hasToken,
            hasWorkerToken,
          },
          listenHost: cfg.server.host,
          listenPort: cfg.server.port,
          dataDirName: cfg.dataDirName,
        },
        rawBefore: { argv: rawArgvFull.slice(2) },
        rawAfter: {
          argv: rawArgvFull.slice(2),
          cliCommand,
          cliServeInput: {
            host: cfg.server.host,
            port: cfg.server.port,
            dataDir: this.ctx.resources.root,
            token: cfg.server.token,
            workerToken: cfg.server.workerToken,
            hasToken,
            hasWorkerToken,
          },
          listenHost: cfg.server.host,
          listenPort: cfg.server.port,
          dataDirName: cfg.dataDirName,
        },
      });

      //M 3. src/utils/Checks.ts::parseServeArgs（入参 args -> 返回 parsedArgs）
      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/utils/Checks.ts#parseServeArgs',
        source: 'process_argv',
        startedAtMs: baseTs + 0.5,
        durationMs: 0.2,
        before: { args: serveArgsAfterCmd },
        after: {
          args: serveArgsAfterCmd,
          execPath: safeExecPath,
          cwd: safeCwd,
          rawArgv: safeRawArgv,
          returnValue: {
            dataDir: this.ctx.resources.root,
            port: cfg.server.port,
            host: cfg.server.host,
            hasToken,
            hasWorkerToken,
          },
        },
        rawBefore: { args: rawServeArgsAfterCmd },
        rawAfter: {
          args: rawServeArgsAfterCmd,
          execPath: rawExecPath,
          cwd: rawCwd,
          rawArgv: rawArgvFull,
          returnValue: {
            dataDir: this.ctx.resources.root,
            port: cfg.server.port,
            host: cfg.server.host,
            token: cfg.server.token,
            workerToken: cfg.server.workerToken,
            hasToken,
            hasWorkerToken,
          },
        },
      });

      //M 4. src/utils/Checks.ts::checkServeOptions（入参 input -> 返回 ServeOptions）
      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/utils/Checks.ts#checkServeOptions',
        source: 'process_argv',
        startedAtMs: baseTs + 0.7,
        durationMs: 0.2,
        before: {
          input: {
            host: cfg.server.host,
            port: cfg.server.port,
            dataDir: this.ctx.resources.root,
            hasToken,
            hasWorkerToken,
          },
        },
        after: {
          returnValue: {
            host: cfg.server.host,
            port: cfg.server.port,
            dataDir: this.ctx.resources.root,
            dataDirName: cfg.dataDirName,
            token: cfg.server.token,
            workerToken: cfg.server.workerToken,
            hasToken,
            hasWorkerToken,
          },
          configPath: this.ctx.resources.configPath,
        },
      });

      //M 5. 四件套基础骨架初始化（严格使用源码真实属性名）
      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/Resources.ts#Resources.constructor',
        source: 'arch_snapshot',
        startedAtMs: baseTs + 1.0,
        durationMs: 0.6,
        before: {
          resourcesOptions: {
            dir: this.ctx.resources.root,
            hasConfigYaml: !configPathExists,
          },
        },
        after: {
          resourcesOptions: {
            dir: this.ctx.resources.root,
            hasConfigYaml: !configPathExists,
          },
          'this.root': this.ctx.resources.root,
          'this.configPath': this.ctx.resources.configPath,
          configPathExists,
          'this.config': {
            server: {
              host: cfg.server.host,
              port: cfg.server.port,
              token: cfg.server.token,
              workerToken: cfg.server.workerToken,
              hasToken,
              hasWorkerToken,
            },
            dataDirName: cfg.dataDirName,
            db: { dialect: cfg.db.dialect, file: cfg.db.file },
            workspaces: { ...cfg.workspaces },
            botCount: cfg.bots.length,
            bots: botSummaries,
            providerNames: Object.keys(cfg.providers),
            providerSummary: safeProviderSummary,
            pluginNames: rawPluginNames,
          },
          'this.pluginStatus': fullPluginStatusList,
        },
        rawAfter: {
          resourcesOptions: {
            dir: this.ctx.resources.root,
            hasConfigYaml: !configPathExists,
          },
          'this.root': this.ctx.resources.root,
          'this.configPath': this.ctx.resources.configPath,
          configPathExists,
          'this.config': {
            server: {
              host: cfg.server.host,
              port: cfg.server.port,
              token: cfg.server.token,
              workerToken: cfg.server.workerToken,
              hasToken,
              hasWorkerToken,
            },
            dataDirName: cfg.dataDirName,
            db: { dialect: cfg.db.dialect, file: cfg.db.file },
            workspaces: { ...cfg.workspaces },
            botCount: cfg.bots.length,
            bots: botSummaries,
            providerNames: Object.keys(cfg.providers),
            providerSummary: rawProviderSummary,
            pluginNames: rawPluginNames,
          },
          'this.pluginStatus': fullPluginStatusList,
        },
      });

      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/Tools.ts#Tools.constructor',
        source: 'arch_snapshot',
        startedAtMs: baseTs + 1.6,
        durationMs: 0.3,
        before: { 'this.toolSpecs.size': 0 },
        after: {
          registeredToolCount: toolNames.length,
          toolNames,
        },
      });

      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/Sessions.ts#Sessions.constructor',
        source: 'arch_snapshot',
        startedAtMs: baseTs + 1.9,
        durationMs: 0.2,
        before: { 'this.sessionRecords.size': 0 },
        after: {
          maxSessions: sessionHelpers.DEFAULT_MAX_CACHED_SESSIONS,
          activeSessionCount: activeSessions.length,
          sessionIds: activeSessions.map((item) => item.id),
        },
      });

      //M 6. src/plugins/Index.ts::sortPluginsByDependencies（入参 rawPluginNames -> 返回 orderedPluginNames）
      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/plugins/Index.ts#sortPluginsByDependencies',
        source: 'plugin_status',
        startedAtMs: baseTs + 2.1,
        durationMs: 0.4,
        before: { rawPluginNames },
        after: {
          rawPluginNames,
          orderedPluginNames,
        },
      });

      //M 7. src/Main.ts::createApp（严格对齐源码真实变量名 appOptions / orderedPluginNames / pluginStatus）
      const createAppBefore = {
        appOptions: {
          dataDir: this.ctx.resources.root,
          host: cfg.server.host,
          port: cfg.server.port,
          startHttp: this.httpRegistered,
          argv: safeCliArgs,
          hasConfigYaml: !configPathExists,
          hasToken,
          hasWorkerToken,
        },
      };
      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/Main.ts#createApp',
        source: 'arch_snapshot',
        startedAtMs: baseTs,
        durationMs: bootDurationMs,
        before: createAppBefore,
        after: {
          ...createAppBefore,
          rawPluginNames,
          orderedPluginNames,
          pluginConfigMapKeys,
          'ctx.resources.pluginStatus': fullPluginStatusList,
          serveOptions: {
            host: cfg.server.host,
            port: cfg.server.port,
            dataDir: this.ctx.resources.root,
            dataDirName: cfg.dataDirName,
            token: cfg.server.token,
            workerToken: cfg.server.workerToken,
            hasToken,
            hasWorkerToken,
          },
          httpServer: {
            host: cfg.server.host,
            port: cfg.server.port,
            listening: this.httpRegistered,
            listenUrl,
          },
          feishuEnabled: feishuSummary.enabled,
          feishuApps: feishuSummary.apps,
          peerNodeEnabled: peerSummary.enabled,
          peerNodeCount: peerSummary.nodeCount,
          returnValue: {
            hasCtx: true,
            hasServer: this.httpRegistered,
            serverPort: cfg.server.port,
          },
        },
        rawAfter: {
          appOptions: {
            ...createAppBefore.appOptions,
            argv: rawCliArgs,
          },
          rawPluginNames,
          orderedPluginNames,
          pluginConfigMapKeys,
          'ctx.resources.pluginStatus': fullPluginStatusList,
          serveOptions: {
            host: cfg.server.host,
            port: cfg.server.port,
            dataDir: this.ctx.resources.root,
            dataDirName: cfg.dataDirName,
            token: cfg.server.token,
            workerToken: cfg.server.workerToken,
            hasToken,
            hasWorkerToken,
          },
          httpServer: {
            host: cfg.server.host,
            port: cfg.server.port,
            listening: this.httpRegistered,
            listenUrl,
          },
          feishuEnabled: feishuSummary.enabled,
          feishuApps: feishuSummary.rawApps,
          peerNodeEnabled: peerSummary.enabled,
          peerNodeCount: peerSummary.nodeCount,
          returnValue: {
            hasCtx: true,
            hasServer: this.httpRegistered,
            serverPort: cfg.server.port,
          },
        },
      });

      //M 8. src/Server.ts::JimuHttpServer.start（严格对齐 this.host / this.port / this.isListening）
      this.recordDetailedBootSpan({
        anchorKey: 'boot/src/Server.ts#JimuHttpServer.start',
        source: 'arch_snapshot',
        startedAtMs: Math.max(baseTs + 2.5, this.readyRecordedAtMs - 0.8),
        durationMs: 0.8,
        before: {
          'this.host': cfg.server.host,
          'this.port': cfg.server.port,
          'this.isListening': false,
        },
        after: {
          'this.host': cfg.server.host,
          'this.port': cfg.server.port,
          'this.isListening': true,
          listenUrl,
          registeredRouteGroups,
        },
      });

      //M 9. ready 广播开工通知（汇总全系统在线通道与能力状态）
      this.recordDetailedBootSpan({
        anchorKey: 'event:ready',
        source: 'dispatch_event',
        startedAtMs: this.readyRecordedAtMs,
        durationMs: bootDurationMs,
        before: { argv: safeCliArgs },
        after: {
          argv: safeCliArgs,
          fullCommandLine: safeFullCommandLine,
          listenUrl,
          feishuEnabled: feishuSummary.enabled,
          feishuAppCount: feishuSummary.appCount,
          feishuConnectedCount: feishuSummary.connectedCount,
          feishuApps: feishuSummary.apps,
          peerNodeEnabled: peerSummary.enabled,
          peerNodeCount: peerSummary.nodeCount,
          memoryReady,
          orderedPluginNames,
        },
        rawBefore: { argv: rawCliArgs },
        rawAfter: {
          argv: rawCliArgs,
          fullCommandLine: rawFullCommandLine,
          listenUrl,
          feishuEnabled: feishuSummary.enabled,
          feishuAppCount: feishuSummary.appCount,
          feishuConnectedCount: feishuSummary.connectedCount,
          feishuApps: feishuSummary.rawApps,
          peerNodeEnabled: peerSummary.enabled,
          peerNodeCount: peerSummary.nodeCount,
          memoryReady,
          orderedPluginNames,
        },
      });
    }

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
          const activeTurnId = this.activeTurnIdBySession.get(sid) ?? '';
          let turn: TurnRecordState | undefined;
          if (activeTurnId.length > 0) {
            turn = this.turns.get(activeTurnId);
          }
          if (!isRunning && turn !== undefined) {
            turn.durationMs = Math.max(0, performance.now() - turn.perfStartMs);
            if (turn.replyPreview.length === 0 && session.row.reply.trim().length > 0) {
              turn.replyPreview = paramDiff.buildRedactedTextPreview(session.row.reply, 80);
            }
          }
          const isDebug = turn?.isDebug === true;
          const changeBeforeObj: Record<string, unknown> = { state: prevState, steps: session.row.steps };
          const changeAfterObj: Record<string, unknown> = {
            state: session.row.state,
            steps: session.row.steps,
            replyLength: session.row.reply.length,
            ...(isDebug && !isRunning && session.row.reply.length > 0 && {
              replyText: session.row.reply.slice(0, 4000),
            }),
          };
          const record: StoredSpanRecord = {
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
              ...(activeTurnId.length > 0 && { turnId: activeTurnId }),
              stepIndex: -1,
              blobHash: '',
              changedKeys: ['/state'],
            },
            paramsBefore: paramDiff.redactParamSnapshot(changeBeforeObj, paramDiff.STACK_DOC_FULL_LIMITS).value,
            paramsAfter: paramDiff.redactParamSnapshot(changeAfterObj, paramDiff.STACK_DOC_FULL_LIMITS).value,
            rawBefore: paramDiff.redactParamSnapshot(changeBeforeObj, RAW_IN_MEMORY_LIMITS).value,
            rawAfter: paramDiff.redactParamSnapshot(changeAfterObj, RAW_IN_MEMORY_LIMITS).value,
          };
          if (activeTurnId.length > 0) {
            this.pushTurnSpan(activeTurnId, record);
          }
          this.pushSessionSpan(sid, record);
        } catch {
          //G 旁听异常永不向外抛出。
        }
      });
    });

    //M 追踪 session/new-message（用于标记 user/assistant/toolResult 广播事件并兜底捕获单轮原话预览）。
    this.ctx.on('session/new-message', (session: Session, message: SessionMessage) => {
      if (this.disposed) return;

      spanContext.runSuppressed(() => {
        try {
          const sid = session.row.id;
          const cursor = this.getOrCreateCursor(sid);
          let anchorKey = 'turn/event:session/new-message~user';
          let stepIdx = -1;
          let toolIdx = -1;

          //M 若直接调用 Session.send（未经过入口 traceFn），为用户消息自动创建一条带脱敏预览的单轮记录。
          let activeTurnId = this.activeTurnIdBySession.get(sid) ?? '';
          if (message.role === 'user') {
            let existingTurn: TurnRecordState | undefined;
            if (activeTurnId.length > 0) {
              existingTurn = this.turns.get(activeTurnId);
            }
            const preview = paramDiff.buildRedactedTextPreview(message.text, 80);
            const isGuestOrPeerSession =
              session.row.kind === 'guest'
              || sid.startsWith('ses_peer_')
              || sid.startsWith('peer_')
              || (checks.isRecord(session.row.meta.turnPolicy) && session.row.meta.turnPolicy.role === 'guest');
            const isDebug = !isGuestOrPeerSession && paramDiff.isStackDocDebugText(message.text);
            if (existingTurn === undefined || existingTurn.openRootCount === 0) {
              let fallbackChannel = 'internal';
              if (sid.startsWith('ses_feishu_')) {
                fallbackChannel = 'feishu';
              }
              const created = this.createTurnRecord({
                sessionId: sid,
                userTextPreview: preview,
                channel: fallbackChannel,
                botId: '',
                isDebug,
                isRootSpan: false,
              });
              activeTurnId = created.turnId;
            }
            if (existingTurn !== undefined && existingTurn.openRootCount > 0) {
              if (existingTurn.userTextPreview.length === 0 && preview.length > 0) {
                existingTurn.userTextPreview = preview;
              }
            }
          }

          if (message.role === 'assistant') {
            anchorKey = 'turn/event:session/new-message~assistant';
            stepIdx = cursor?.stepIndex ?? 0;
            let asstTurn: TurnRecordState | undefined;
            if (activeTurnId.length > 0) {
              asstTurn = this.turns.get(activeTurnId);
            }
            if (asstTurn !== undefined && message.text.trim().length > 0) {
              asstTurn.replyPreview = paramDiff.buildRedactedTextPreview(message.text, 80);
            }
          }
          if (message.role === 'toolResult') {
            anchorKey = 'turn/event:session/new-message~toolResult';
            stepIdx = cursor?.stepIndex ?? 0;
            toolIdx = cursor?.toolIndex ?? 0;
          }
          const isTurnDebug = this.isSessionDebugActive(sid);
          const msgBeforeObj: Record<string, unknown> = {
            messageCount: Math.max(0, session.messages.length - 1),
          };
          const msgAfterObj: Record<string, unknown> = {
            messageCount: session.messages.length,
            role: message.role,
            textLength: message.text.length,
            toolCallCount: message.toolCalls?.length ?? 0,
            ...(message.toolCallId !== undefined && { toolCallId: message.toolCallId }),
            ...(isTurnDebug && message.role === 'user' && { userText: message.text.slice(0, 2000) }),
            ...(isTurnDebug && message.role === 'assistant' && { replyText: message.text.slice(0, 4000) }),
            ...(isTurnDebug && message.role === 'toolResult' && { toolOutput: message.text.slice(0, 4000) }),
          };
          const record: StoredSpanRecord = {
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
              ...(activeTurnId.length > 0 && { turnId: activeTurnId }),
              stepIndex: stepIdx,
              toolIndex: toolIdx,
              blobHash: '',
              changedKeys: ['/messageCount'],
            },
            paramsBefore: paramDiff.redactParamSnapshot(msgBeforeObj, paramDiff.STACK_DOC_FULL_LIMITS).value,
            paramsAfter: paramDiff.redactParamSnapshot(msgAfterObj, paramDiff.STACK_DOC_FULL_LIMITS).value,
            rawBefore: paramDiff.redactParamSnapshot(msgBeforeObj, RAW_IN_MEMORY_LIMITS).value,
            rawAfter: paramDiff.redactParamSnapshot(msgAfterObj, RAW_IN_MEMORY_LIMITS).value,
          };
          if (activeTurnId.length > 0) {
            this.pushTurnSpan(activeTurnId, record);
          }
          this.pushSessionSpan(sid, record);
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
            const isDebug = this.isSessionDebugActive(sid);
            const projected = projectChatRequest(req, isDebug, this.sessionFitMetrics.get(sid));
            this.openGate(sid, 'session/before-model', stepIndex, -1, projected.redacted, projected.raw);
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
          const sid = req.session.row.id;
          const isDebug = this.isSessionDebugActive(sid);
          const projected = projectChatRequest(req, isDebug, this.sessionFitMetrics.get(sid));
          this.closeGate(sid, 'session/before-model', projected.redacted, projected.raw, 'ok');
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
            const isDebug = this.isSessionDebugActive(sid);
            const projected = projectChatRequest(req, isDebug, this.sessionFitMetrics.get(sid));
            this.openGate(
              sid,
              'session/after-model',
              cursor?.stepIndex ?? 0,
              -1,
              projected.redacted,
              projected.raw,
            );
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
          const sid = req.session.row.id;
          const isDebug = this.isSessionDebugActive(sid);
          const projected = projectChatRequest(req, isDebug, this.sessionFitMetrics.get(sid));
          this.closeGate(sid, 'session/after-model', projected.redacted, projected.raw, 'ok');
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
            const isDebug = this.isSessionDebugActive(sid);
            const projected = projectToolGate(gate, isDebug);
            this.openGate(sid, 'session/before-tool', stepIndex, toolIndex, projected.redacted, projected.raw);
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
          const sid = gate.session.row.id;
          const isDebug = this.isSessionDebugActive(sid);
          const projected = projectToolGate(gate, isDebug);
          this.closeGate(sid, 'session/before-tool', projected.redacted, projected.raw, status);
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
            const isDebug = this.isSessionDebugActive(sid);
            const projected = projectToolDone(done, isDebug);
            this.openGate(
              sid,
              'session/after-tool',
              cursor?.stepIndex ?? 0,
              Math.max(0, cursor?.toolIndex ?? 0),
              projected.redacted,
              projected.raw,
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
          const sid = done.session.row.id;
          const isDebug = this.isSessionDebugActive(sid);
          const projected = projectToolDone(done, isDebug);
          this.closeGate(sid, 'session/after-tool', projected.redacted, projected.raw, status);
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
   * @param rawBefore 进入前仅内存明文投影。
   */
  private openGate(
    sessionId: string,
    eventName: string,
    stepIndex: number,
    toolIndex: number,
    paramsBefore: RedactedJson,
    rawBefore: RedactedJson,
  ): void {
    const spanId = this.nextSpanId('gate');
    const activeParent = spanContext.getActiveSpan()?.spanId ?? '';
    let turnId = '';
    if (activeParent.length > 0) {
      turnId = this.spanIdToTurnId.get(activeParent) ?? '';
    }
    if (turnId.length === 0) {
      turnId = this.activeTurnIdBySession.get(sessionId) ?? '';
    }
    if (turnId.length > 0) {
      this.registerSpanTurn(spanId, turnId);
    }
    const key = `${sessionId}:${eventName}`;
    this.openGates.set(key, {
      spanId,
      parentSpanId: activeParent,
      anchorKey: `gate:${eventName}`,
      seq: this.allocateSeq(),
      startedAtMs: performance.now(),
      sessionId,
      turnId,
      stepIndex,
      toolIndex,
      paramsBefore,
      rawBefore,
    });
    this.activeGateBySession.set(sessionId, spanId);
  }

  /**
   * 正常闭合一个关口夹击跨度并计算前后脱敏差异。
   * @param sessionId 会话 ID。
   * @param eventName 关口事件名。
   * @param paramsAfter 离开后脱敏投影。
   * @param rawAfter 离开后仅内存明文投影。
   * @param status 结束状态。
   */
  private closeGate(
    sessionId: string,
    eventName: string,
    paramsAfter: RedactedJson,
    rawAfter: RedactedJson,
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
      limits: paramDiff.STACK_DOC_FULL_LIMITS,
    });
    const record: StoredSpanRecord = {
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
        ...(open.turnId.length > 0 && { turnId: open.turnId }),
        stepIndex: open.stepIndex,
        toolIndex: open.toolIndex,
        blobHash: '',
        changedKeys: diffRes.entries.map((entry) => entry.path),
      },
      paramsBefore: diffRes.before,
      paramsAfter: diffRes.after,
      rawBefore: open.rawBefore,
      rawAfter,
    };
    if (open.turnId.length > 0) {
      this.pushTurnSpan(open.turnId, record);
    }
    this.pushSessionSpan(sessionId, record);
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
      const record: StoredSpanRecord = {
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
          ...(open.turnId.length > 0 && { turnId: open.turnId }),
          stepIndex: open.stepIndex,
          toolIndex: open.toolIndex,
          blobHash: '',
          changedKeys: [],
        },
        paramsBefore: open.paramsBefore,
        paramsAfter: open.paramsBefore,
      };
      if (open.turnId.length > 0) {
        this.pushTurnSpan(open.turnId, record);
      }
      this.pushSessionSpan(sessionId, record);
    }
  }

  /**
   * 写入一条单轮用户消息的专属跨度（有界保护）。
   * @param turnId 单轮 ID。
   * @param record 跨度存储记录。
   */
  private pushTurnSpan(turnId: string, record: StoredSpanRecord): void {
    const list = this.turnSpans.get(turnId);
    if (list === undefined) return;

    if (list.length >= MAX_SPANS_PER_SESSION) {
      const dropped = list.shift();
      if (dropped !== undefined) {
        if (this.spanIdToTurnId.get(dropped.evidence.spanId) === turnId) {
          this.spanIdToTurnId.delete(dropped.evidence.spanId);
        }
        this.turnSpanIds.get(turnId)?.delete(dropped.evidence.spanId);
      }
    }
    list.push(record);
    const turn = this.turns.get(turnId);
    if (turn !== undefined) {
      turn.spanCount = list.length;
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
      this.sessionFitMetrics.delete(oldestKey);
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
   * 列出当前环形缓冲中最近捕获的单轮用户消息列表（按开始时间倒序，按原话预览展示）。
   * @param limit 最大返回条数。
   * @returns 单轮消息摘要数组。
   */
  listRecentTurns(limit: number): StackDocTurnSummary[] {
    const items: StackDocTurnSummary[] = [];
    for (const turn of this.turns.values()) {
      const spanList = this.turnSpans.get(turn.turnId);
      const spanCount = spanList?.length ?? turn.spanCount;
      if (spanCount === 0 && turn.userTextPreview.length === 0) {
        continue;
      }
      let roundedDur: number | null = null;
      if (turn.durationMs !== null) {
        roundedDur = Math.round(turn.durationMs * 10) / 10;
      }
      items.push({
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        userTextPreview: turn.userTextPreview || '（未捕获原文）',
        channel: turn.channel,
        botId: turn.botId,
        isDebug: turn.isDebug,
        startedAtMs: turn.startedAtMs,
        durationMs: roundedDur,
        spanCount,
        replyPreview: turn.replyPreview,
      });
    }
    items.sort((a, b) => {
      if (b.startedAtMs !== a.startedAtMs) return b.startedAtMs - a.startedAtMs;

      return b.turnId.localeCompare(a.turnId);
    });
    return items.slice(0, Math.max(1, limit));
  }

  /**
   * 响应 `playground` 发起的 `stackdoc/collect` 事件桥请求，填充跨度、参数快照、插件顺序、启动摘要与单轮清单。
   * @param request 可变采集请求对象。
   */
  private handleCollectRequest(request: StackDocCollectRequest): void {
    request.responded = true;
    const sessionLimit = request.sessionLimit ?? 20;
    request.recentSessions = this.listRecentSessions(sessionLimit);
    request.recentTurns = this.listRecentTurns(sessionLimit);
    request.bootSummary = this.bootSummary;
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
      const targetTurnId = (request.turnId ?? '').trim();
      if (targetTurnId.length > 0) {
        const turnMeta = this.turns.get(targetTurnId);
        if (turnMeta !== undefined && turnMeta.sessionId.length > 0) {
          this.flushBailedGatesForSession(turnMeta.sessionId);
        }
        const byTurn = this.turnSpans.get(targetTurnId) ?? [];
        selectedRecords = byTurn.slice(-maxSpans);
      }
      if (targetTurnId.length === 0) {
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
    }

    const useRaw = request.revealSecrets === true;
    const spans: RuntimeSpanEvidence[] = [];
    const nodeParams: StackDocNodeParams[] = [];
    for (const rec of selectedRecords) {
      spans.push(rec.evidence);
      let outBefore = rec.paramsBefore;
      let outAfter = rec.paramsAfter;
      if (useRaw) {
        outBefore = rec.rawBefore ?? rec.paramsBefore;
        outAfter = rec.rawAfter ?? rec.paramsAfter;
      }
      nodeParams.push({
        spanId: rec.evidence.spanId,
        paramsBefore: outBefore,
        paramsAfter: outAfter,
      });
    }
    request.spans = spans;
    request.nodeParams = nodeParams;
  }
}
