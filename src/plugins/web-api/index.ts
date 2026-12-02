/**
 * 纯后端管理与对话 JSON API 插件（Cordis Service: webApi）：
 * 挂接现有 Fastify 5 服务，全部读写接口强制 SEC-01/SEC-02/SEC-03 原生鉴权与配置写前全量预校验，
 * 并提供同步对话（POST /api/message）、异步受理（POST /api/message/async -> 202 Accepted）
 * 与实时 SSE seq 增量断线续传流（GET /api/sessions/:id/events）。
 */
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type { Session, SessionState } from '../../Sessions.ts';
import * as channelHelpers from '../../utils/ChannelHelpers.ts';
import * as checks from '../../utils/Checks.ts';
import type { RelayMessageRecord } from '../../types/Collab.ts';
import type { TraceRecordPayload } from '../../types/Trace.ts';
import type { QueueChange, QueueSettled } from '../agent-core/SessionQueue.ts';
import type {} from '../peer-node/index.ts';
import type { TraceService } from '../trace/index.ts';
import type { PluginContract } from '../Contract.ts';
import * as compressionMod from './Compression.ts';
import * as notifyMod from './Notify.ts';
import * as replyAckMod from './ReplyAck.ts';
import * as webChatLoggerMod from './WebChatLogger.ts';
import * as asyncRunManagerMod from './routes/AsyncRunManager.ts';
import * as audioTranscribeMod from './routes/AudioTranscribe.ts';
import * as messageAsyncMod from './routes/MessageAsync.ts';
import * as messageRoutesMod from './routes/MessageRoutes.ts';
import * as parsers from './routes/Parsers.ts';
import * as sessionActionRoutesMod from './routes/SessionActionRoutes.ts';
import * as sessionListRoutesMod from './routes/SessionListRoutes.ts';
import * as sessionStreamMod from './routes/SessionStream.ts';
import * as settingsRoutesMod from './routes/SettingsRoutes.ts';
import type * as routeTypes from './routes/Types.ts';

export * from './Compression.ts';
export * from './Notify.ts';
export * from './ReplyAck.ts';
export * from './SessionExport.ts';
export * from './WebChatLogger.ts';
export { formatSseFrame, parseSseAfterSeq } from './routes/SseSessionStream.ts';

/** 插件唯一标识名称。 */
export const name = 'web-api';

/** 插件语义化版本号。 */
export const version = '0.3.0';

/** Cordis 注入依赖（需等待 resources、bots、sessions 与 workspaces 就绪）。 */
export const inject = ['resources', 'bots', 'sessions', 'workspaces'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L4',
    summary: '纯后端管理与对话 JSON API、SSE 实时推流、待阅回复确认与桌面通知路由插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['db', 'modelPi', 'trace', 'relay', 'sessionQueue', 'peerNode'],
    coreServices: ['resources', 'sessions', 'tools'],
  },
  reads: {
    configKeys: [
      'config.server.token',
      'config.server.workerToken',
      'config.providers',
      'config.raw',
      'config.raw.ui.require_reply_ack',
      'config.raw.ports.shell',
      'plugins[web-api].sseHeartbeatMs',
    ],
    envVars: [],
    tables: ['reply_acks', 'reply_ack_settings', 'messages', 'sessions', 'relay_messages', 'relay_workers'],
    events: [
      'http/register',
      'config/reloaded',
      'ready',
      'internal/dispatch',
      'trace/record',
      'session/change',
      'session-queue/changed',
      'session-queue/settled',
      'relay/message-replied',
      'relay/message-closed',
    ],
  },
  writes: {
    tables: ['reply_acks', 'reply_ack_settings'],
    sessionMetaKeys: ['traceEnabled', 'ownerUserId', 'ownerUsername', 'ownerRole', 'workspace', 'botId', 'botName'],
    spawnsSessions: [],
    events: [],
    services: ['webApi', 'notifyDesktop'],
  },
  exits: {
    routes: [
      '/api/bots',
      '/api/models/health',
      '/api/peer/message',
      '/api/message',
      '/api/message/async',
      '/api/messages/:id',
      '/api/sessions/*',
      '/api/settings/*',
      '/api/media/inbox',
      '/api/audio/transcribe',
      '/api/system/notify',
      '/api/system/attention',
      '/api/ui/reply-ack/settings',
      '/api/replies/*',
    ],
    tools: ['send_desktop_notify'],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 调用 webApi.dispose() 关闭全部活跃 SSE 流并清心跳定时器，同时挂接 Fastify preClose 兜底；HTTP 路由与 gzip 钩子需重启生效。',
} as const satisfies PluginContract;

declare module 'cordis' {
  interface Context {
    webApi: WebApiService;  /** 纯后端 JSON API 与 SSE 实时推送服务 */
  }
}

/**
 * 纯后端 JSON API 与 SSE 实时推送服务：
 * 在 Fastify 监听前通过 http/register 挂接全部核心路由、异步 202 接口及 SSE 事件流。
 */
export class WebApiService extends cordis.Service {
  private mountedServer: JimuHttpServer | undefined;                    /** Fastify HTTP 服务实例 */
  private readonly sseHeartbeatMs: number;                              /** SSE 心跳周期毫秒数 */
  private readonly asyncManager: asyncRunManagerMod.AsyncRunManager;    /** 后台异步受理与 Relay 结算管理器 */
  private readonly streamHub: sessionStreamMod.SseStreamHub;            /** SSE 订阅集合与推流总控中心 */
  private disposed = false;                                             /** 服务已卸载标志 */

  /**
   * 初始化纯后端 JSON API 服务：监听 http/register 挂载路由，并在 config/reloaded 与会话/轨迹事件中同步状态。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'webApi');
    this.sseHeartbeatMs = parsers.parseSseHeartbeatMs(rawConfig);
    this.asyncManager = new asyncRunManagerMod.AsyncRunManager({
      ctx,
      isDisposed: () => this.disposed,
      finalizeStreamsForSession: (sessionId) => this.streamHub.finalizeStreamsForSession(sessionId),
    });
    this.streamHub = new sessionStreamMod.SseStreamHub({
      ctx,
      asyncRuns: this.asyncManager.asyncRuns,
      isDisposed: () => this.disposed,
    });
    notifyMod.mountDesktopNotify({ ctx });

    //M HTTP 服务进入监听前触发 http/register，挂载纯后端 JSON 与 SSE 路由。
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    //M 配置重载成功后热更新 HTTP 服务持有的双令牌，无需重启进程。
    ctx.on('config/reloaded', (next: checks.JimuConfig) => {
      if (this.mountedServer !== undefined) {
        this.mountedServer.updateToken(next.server.token, next.server.workerToken);
      }
    });

    //M 旁听 Cordis 全量事件派发与 trace/record，仅当存在该会话 SSE 订阅时唤醒增量推送。
    ctx.on('internal/dispatch', (_mode, eventName, args: unknown[]) => {
      if (this.disposed || !this.streamHub.hasActiveStreams()) return;
      if (typeof eventName !== 'string') return;

      if (eventName === 'trace' || eventName.startsWith('trace/') || eventName.startsWith('internal/')) {
        return;
      }

      const targetSessionId = parsers.extractSessionIdFromArgs(args);
      if (targetSessionId !== undefined && this.streamHub.hasStreamsForSession(targetSessionId)) {
        queueMicrotask(() => {
          this.streamHub.pumpStreamsForSession(targetSessionId);
        });
      }
    });

    ctx.on('trace/record', (payload: TraceRecordPayload) => {
      if (this.disposed || !this.streamHub.hasActiveStreams()) return;
      if (!checks.isRecord(payload) || typeof payload.sessionId !== 'string') return;

      const targetSessionId = payload.sessionId.trim();
      if (targetSessionId.length > 0 && this.streamHub.hasStreamsForSession(targetSessionId)) {
        queueMicrotask(() => {
          this.streamHub.pumpStreamsForSession(targetSessionId);
        });
      }
    });

    ctx.on('session/change', (session: Session, prevState: SessionState) => {
      if (this.disposed) return;

      this.streamHub.handleSessionChange(session, prevState);
    });

    ctx.on('session-queue/changed', (change: QueueChange) => {
      if (this.disposed) return;

      this.streamHub.handleQueueChanged(change);
    });

    ctx.on('session-queue/settled', (settled: QueueSettled) => {
      if (this.disposed) return;

      void this.streamHub.handleQueueSettled(settled);
    });

    ctx.on('relay/message-replied', (repliedMessage: RelayMessageRecord) => {
      if (this.disposed) return;

      const sid = (repliedMessage.sessionId ?? '').trim();
      const fromWorkerLower = (repliedMessage.fromWorker ?? '').trim().toLowerCase();
      const isWebOrigin = fromWorkerLower.startsWith('web:');
      const isDesktopSession =
        sid.length > 0
        && (isWebOrigin || (!channelHelpers.isFeishuSessionId(sid) && !channelHelpers.isPeerSessionId(sid)));

      const settledAsync = this.asyncManager.handleRelayMessageReplied(repliedMessage);

      //M #416：无论同会话是否仍有并发挂起 Relay 或是否经由 asyncRuns，一律立即广播 SSE 刷新帧，消除 F5 延迟。
      if (sid.length > 0) {
        this.streamHub.broadcastRelayReplied(repliedMessage);
      }

      //M #413：桌面/Web 会话收到外部 Relay 回信时，异步触发本机任务栏温和闪烁提醒（单测静默抑制）。
      if (settledAsync || isDesktopSession) {
        void notifyMod.requestDesktopAttention(this.ctx).catch(() => undefined);
      }

      if (settledAsync || !isDesktopSession) return;

      const replyText = repliedMessage.replyText ?? '';
      if (replyText.trim().length === 0) return;

      const memSes = this.ctx.sessions.get(sid);
      const rawBotId = memSes?.getMeta('botId');
      let botId = repliedMessage.toWorker;
      if (typeof rawBotId === 'string' && rawBotId.trim().length > 0) {
        botId = rawBotId.trim();
      }
      webChatLoggerMod.appendWebChatLog({
        dataDir: webChatLoggerMod.resolveWebChatDataDir(this.ctx),
        channel: 'http',
        botId,
        sessionId: sid,
        role: 'relay',
        senderName: repliedMessage.toWorker,
        text: replyText,
      });
    });

    ctx.on('relay/message-closed', (closedMessage: RelayMessageRecord) => {
      if (this.disposed) return;

      this.asyncManager.handleRelayMessageClosed(closedMessage);
    });

    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 返回当前 SSE 实时推流运行态脱敏统计（供架构画布观测接口只读消费）。
   * @returns 在线连接数、累计连接/推帧计数与最近会话摘要。
   */
  getSseRuntimeStats(): routeTypes.SseRuntimeStats {
    return this.streamHub.getSseRuntimeStats();
  }

  /**
   * 插件卸载或容器关闭时彻底关闭全部活跃 SSE 流并清空定时器与追踪缓存。
   */
  dispose(): void {
    if (this.disposed) return;

    this.disposed = true;
    this.streamHub.closeAllSseStreams();
    this.asyncManager.clear();
  }

  /**
   * 将全部 Stage 2 / Stage 4 纯后端 JSON 与 SSE 路由注册到 Fastify 5 实例。
   * @param server JimuHttpServer 实例。
   */
  registerRoutes(server: JimuHttpServer): void {
    this.mountedServer = server;
    const app = server.getFastify();
    compressionMod.registerGzipCompressionHook({ server });
    notifyMod.registerNotifyRoute({ server, ctx: this.ctx });
    replyAckMod.registerReplyAckRoutes({ server, ctx: this.ctx });

    //M HTTP 关停前立即关闭全部活跃 SSE 流与心跳定时器，避免 Fastify close() 被长连接挂死。
    app.addHook('preClose', () => {
      this.streamHub.closeAllSseStreams();
    });

    const deps: routeTypes.WebApiRouteDeps = {
      ctx: this.ctx,
      server,
      isDisposed: () => this.disposed,
      getSseHeartbeatMs: () => this.sseHeartbeatMs,
      getTraceService: (): TraceService | undefined => this.ctx.get('trace'),
      asyncRuns: this.asyncManager.asyncRuns,
      pendingRelayRuns: this.asyncManager.pendingRelayRuns,
      markRelayRunSettled: (relayMessageId) => {
        this.asyncManager.markRelayRunSettled(relayMessageId);
      },
      trySettlePendingRelayRun: (relayMessageId) => this.asyncManager.trySettlePendingRelayRun(relayMessageId),
      markAsyncRunStarted: (params) => this.asyncManager.markAsyncRunStarted(params),
      executeAsyncMessage: (runState, input, queueHandle) =>
        this.asyncManager.executeAsyncMessage(runState, input, queueHandle),
      finalizeStreamsForSession: (sessionId) => this.streamHub.finalizeStreamsForSession(sessionId),
    };

    settingsRoutesMod.registerSettingsRoutes(deps);
    messageRoutesMod.registerMessageRoutes(deps);
    messageAsyncMod.registerMessageAsyncRoute(deps);
    sessionListRoutesMod.registerSessionListRoutes(deps);
    sessionStreamMod.registerSessionStreamRoute(deps, this.streamHub);
    sessionActionRoutesMod.registerSessionActionRoutes(deps);
    audioTranscribeMod.registerAudioTranscribeRoute(deps);
  }
}

/**
 * 挂载 web-api 插件并提供 ctx.webApi 服务。
 * @param ctx Cordis 插件上下文。
 * @param rawConfig 可选插件配置对象。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  new WebApiService(ctx, rawConfig);
}
