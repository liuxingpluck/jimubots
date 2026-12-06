// @ts-check
/**
 * 积木 AI 实时语音流式识别与决策路由（归属 ch_web_api 插件目录）：
 * 1. HTTP `POST /api/decision/evaluate`：直接将文本指令与会话地图节点上下文交由 Decision 插件判定执行；
 * 2. WebSocket `GET /api/voice/stream`：实时接收前端 16kHz Float32 PCM 音频帧运行本地 sherpa-onnx 识别，
 *    说话停顿或手动 flush 时自动调用决策模型；判定为 hold 停顿则保留当前语音缓冲等待继续补充。
 */
import * as fastifyWebsocket from '@fastify/websocket';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as voiceAsrHelper from '../decision/VoiceAsrHelper.js';
import * as httpAuth from './HttpAuth.js';

/** 语音识别积攒未定文本的最大字符上限，防止长连接长时间静默堆积。 */
const MAX_PENDING_TRANSCRIPT_CHARS = 800;

/**
 * 受控 WebSocket 连接最小接口契约。
 * @typedef {Object} VoiceWsSocket
 * @property {number} readyState 当前套接字就绪状态码。
 * @property {(data: string) => void} send 发送文本帧方法。
 * @property {(code?: number, reason?: string) => void} close 关闭连接方法。
 * @property {(event: string, listener: (...args: unknown[]) => void) => void} on 事件监听方法。
 */

/**
 * 向 WebSocket 客户端安全发送 JSON 消息（仅在连接打开时发送）。
 * @param {{ readonly socket: VoiceWsSocket, readonly payload: Record<string, unknown> }} input 套接字与待发送负载。
 * @returns {void} 无返回值。
 */
function 发送WsJson(input) {
  if (input.socket.readyState !== 1) return;
  try {
    input.socket.send(JSON.stringify(input.payload));
  } catch {
    // 忽略发送瞬间连接断开
  }
}

/**
 * 注册语音流 WebSocket 与决策判定 HTTP 接口。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 在路由装配阶段调用。
 * 建议英文：registerVoiceAndDecisionRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与总线门面。
 * @returns {void} 无返回值。
 */
export function 注册语音与决策路由(deps) {
  const app = deps.app;                                                        // Fastify HTTP 服务实例
  const bus = deps.bus;                                                        // 强类型总线门面

  //==========================================================
  //  1. 文本/事件直接触发决策模型接口（POST /api/decision/evaluate）
  //==========================================================
  app.post('/api/decision/evaluate', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });
    if (req.body !== undefined && !recordUtils.isPlainObject(req.body)) {
      await reply.code(400).send({ ok: false, error: '请求体必须为 JSON 对象' });
      return;
    }
    const body = recordUtils.toPlainObject(req.body);
    const transcript = recordUtils.readStringField({ record: body, keys: ['transcript', 'text'] });
    if (transcript.length === 0) {
      await reply.code(400).send({ ok: false, error: 'transcript 不能为空' });
      return;
    }

    const botId = recordUtils.readOptionalText({ record: body, key: 'botId', trim: false });
    const activeSessionId = recordUtils.readOptionalText({ record: body, key: 'activeSessionId', trim: false });
    const model = recordUtils.readOptionalText({ record: body, key: 'model', trim: false });
    const result = await bus.CallFn({
      from: 'ch_web_api',
      plugin: 'decision',
      fn: 'evaluateUtterance',
      args: [{ botId, transcript, activeSessionId, model }],
      reason: 'HTTP 接口触发决策模型分析语音/文本指令',
    });
    await reply.code(200).send(result);
  });

  //==========================================================
  //  2. 注册 @fastify/websocket 并挂载实时语音 PCM 流端点
  //==========================================================
  app.register(fastifyWebsocket.default);
  app.register(async (wsApp) => {
    /**
     * 处理单条实时语音 WebSocket 连接。
     * @param {unknown} rawSocket WebSocket 原始连接对象。
     * @param {import('fastify').FastifyRequest} req Fastify 请求对象。
     */
    const onVoiceSocket = (rawSocket, req) => {
      const socket = /** @type {VoiceWsSocket} */ (rawSocket);
      try {
        httpAuth.assertSessionRequestAuthorized({ bus, req });
      } catch {
        socket.close(1008, 'unauthorized');
        return;
      }

      const resourcesRoot = bus.ReadVal({
        from: 'ch_web_api',
        plugin: 'resources',
        key: 'root',
        reason: '获取当前运行数据根目录用于动态定位本地语音模型',
      });
      const reqQuery = recordUtils.toPlainObject(req.query);
      let botId = recordUtils.readStringField({ record: reqQuery, keys: ['botId'] });
      let activeSessionId = recordUtils.readStringField({ record: reqQuery, keys: ['activeSessionId'] });
      const mode = recordUtils.readStringField({ record: reqQuery, keys: ['mode'] }).toLowerCase();
      const isDictateOnly = mode === 'dictate';                                // 纯听写模式仅实时回传识别文本，绝不替用户删改
      let pendingTranscript = '';                                              // 当判定为 hold 时保留的跨停顿话语缓冲
      let lastPartialText = '';                                                // 上一次推送给前端的局部识别文本
      let evaluating = false;                                                  // 决策串行互斥锁，防重叠并发误判

      const asr = voiceAsrHelper.createVoiceAsrStream(resourcesRoot);
      const cap = voiceAsrHelper.getVoiceAsrCapabilityStatus(resourcesRoot);
      发送WsJson({
        socket,
        payload: {
          type: 'ready',
          asrAvailable: asr.available,
          asrReason: cap.reason,
        },
      });

      const runDecision = async (/** @type {string} */ finalSegment, /** @type {boolean} */ forceFlush) => {
        const cleanSeg = finalSegment.trim();
        let combined = cleanSeg;
        if (pendingTranscript.length > 0 && cleanSeg.length > 0) {
          combined = `${pendingTranscript} ${cleanSeg}`;
        }
        if (pendingTranscript.length > 0 && cleanSeg.length === 0) {
          combined = pendingTranscript;
        }
        combined = combined.slice(-MAX_PENDING_TRANSCRIPT_CHARS).trim();
        if (combined.length === 0) return;

        if (evaluating) {
          pendingTranscript = combined;
          return;
        }
        evaluating = true;
        发送WsJson({ socket, payload: { type: 'status', phase: 'deciding', text: combined } });
        try {
          const result = await bus.CallFn({
            from: 'ch_web_api',
            plugin: 'decision',
            fn: 'evaluateUtterance',
            args: [{ botId, transcript: combined, activeSessionId }],
            reason: '语音流停顿后自动调用决策模型判定意图并编排会话节点',
          });
          if (result.action === 'hold' && !forceFlush) {
            pendingTranscript = combined;
          }
          if (result.action !== 'hold' || forceFlush) {
            pendingTranscript = '';
          }
          发送WsJson({
            socket,
            payload: {
              type: 'decision',
              transcript: combined,
              pending: pendingTranscript,
              result,
            },
          });
        } catch (err) {
          发送WsJson({
            socket,
            payload: {
              type: 'error',
              message: recordUtils.getErrorMessage(err),
            },
          });
        } finally {
          evaluating = false;
        }
      };

      socket.on('message', (rawData, isBinaryArg) => {
        const isBinary = isBinaryArg === true;
        if (isBinary) {
          if (!asr.available) return;
          /** @type {Buffer} */
          let buf = Buffer.alloc(0);
          if (Buffer.isBuffer(rawData)) {
            buf = rawData;
          }
          if (!Buffer.isBuffer(rawData)) {
            buf = Buffer.from(/** @type {ArrayBuffer} */ (rawData));
          }
          const sampleCount = Math.floor(buf.byteLength / 4);
          if (sampleCount <= 0) return;
          const samples = new Float32Array(buf.buffer, buf.byteOffset, sampleCount);
          const recognized = asr.feedPcmFloat32({ samples });
          if (recognized !== lastPartialText) {
            lastPartialText = recognized;
            if (isDictateOnly) {
              发送WsJson({ socket, payload: { type: 'partial', text: recognized } });
            }
            if (!isDictateOnly) {
              let shownText = recognized;
              if (pendingTranscript.length > 0 && recognized.length > 0) {
                shownText = `${pendingTranscript} ${recognized}`;
              }
              if (pendingTranscript.length > 0 && recognized.length === 0) {
                shownText = pendingTranscript;
              }
              发送WsJson({ socket, payload: { type: 'partial', text: shownText } });
            }
          }
          if (asr.isEndpoint()) {
            const finalText = asr.getText();
            asr.reset();
            lastPartialText = '';
            if (finalText.trim().length > 0) {
              if (isDictateOnly) {
                发送WsJson({ socket, payload: { type: 'final', text: finalText.trim() } });
              }
              if (!isDictateOnly) {
                void runDecision(finalText, false);
              }
            }
          }
          return;
        }

        const msgText = String(rawData).trim();
        if (!msgText.startsWith('{')) return;
        try {
          const ctrl = recordUtils.toPlainObject(JSON.parse(msgText));
          const msgType = recordUtils.readStringField({ record: ctrl, keys: ['type'] });
          if (msgType === 'context') {
            const nextBot = recordUtils.readStringField({ record: ctrl, keys: ['botId'] });
            if (nextBot.length > 0) {
              botId = nextBot;
            }
            activeSessionId = recordUtils.readStringField({ record: ctrl, keys: ['activeSessionId'] });
            return;
          }
          if (msgType === 'flush') {
            let currentPartial = '';
            if (asr.available) {
              currentPartial = asr.getText();
              asr.reset();
              lastPartialText = '';
            }
            if (isDictateOnly) {
              if (currentPartial.trim().length > 0) {
                发送WsJson({ socket, payload: { type: 'final', text: currentPartial.trim() } });
              }
              return;
            }
            void runDecision(currentPartial, true);
            return;
          }
          if (msgType === 'text') {
            const spokenText = recordUtils.readStringField({ record: ctrl, keys: ['text'] });
            if (spokenText.length > 0) {
              void runDecision(spokenText, ctrl.force === true);
            }
          }
        } catch {
          // 忽略格式损坏的控制帧
        }
      });

      socket.on('close', () => {
        asr.free();
      });
    };
    Reflect.apply(wsApp.get, wsApp, ['/api/voice/stream', { websocket: true }, onVoiceSocket]);
  });
}
