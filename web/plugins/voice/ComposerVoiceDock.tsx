/**
 * 积木 AI 聊天框底部嵌入式实时语音输入组件（ComposerVoiceDock）：
 * 1. 固定嵌在底部输入框工具条（对话与思考图共用同一输入框），支持一键开启/暂停本地 sherpa-onnx 流式听写；
 * 2. 严格遵守「只增不删」铁律：识别文本持续流式追加到输入框草稿，绝不自动清空或删除用户说过的话，
 *    仅用户手动编辑、删除或发送才会变更草稿；内容增多时输入框平滑撑高，最高限制为内容区 30%。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';

/** 后端流式 ASR 要求的单声道目标采样率（Hz）。 */
const TARGET_SAMPLE_RATE = 16_000;

/** 音频采集缓冲块大小。 */
const AUDIO_BUFFER_SIZE = 4096;

/** 停止采集前留给后端 flush 末句的简短缓冲延迟（毫秒）。 */
const FLUSH_CLOSE_DELAY_MS = 180;

/** 底部语音输入组件属性契约。 */
export interface ComposerVoiceDockProps {
  /** 当前聊天输入框草稿内容。 */
  readonly draft: string;
  /** 草稿更新回调（只增不删追加转写文本）。 */
  readonly onChangeDraft: (nextText: string) => void;
  /** 当前选中机器人 ID。 */
  readonly botId: string;
  /** 输入区是否处于禁用态。 */
  readonly disabled: boolean;
}

/**
 * 构造纯流式听写模式（mode=dictate）的 WebSocket 地址。
 * @param input 当前选中机器人 ID。
 * @returns 完整 ws:// 或 wss:// 流地址。
 */
function buildDictateWsUrl(input: { readonly botId: string }): string {
  const customServer: unknown = Reflect.get(window, '__JIMUBOTS_SERVER__');
  let baseOrigin = window.location.origin;
  if (typeof customServer === 'string' && customServer.trim().startsWith('http')) {
    baseOrigin = customServer.trim().replace(/\/+$/u, '');
  }
  const wsOrigin = baseOrigin.replace(/^http:/u, 'ws:').replace(/^https:/u, 'wss:');
  const params = new URLSearchParams();
  params.set('mode', 'dictate');
  if (input.botId.length > 0) {
    params.set('botId', input.botId);
  }
  return `${wsOrigin}/api/voice/stream?${params.toString()}`;
}

/**
 * 将浏览器原始采样率的单声道 Float32 PCM 线性重采样为 16kHz。
 * @param input 原始浮点采样数组与输入采样率。
 * @returns 16kHz 单声道 Float32Array。
 */
function resampleTo16k(input: {
  /** 原始 Float32 PCM 帧。 */
  readonly samples: Float32Array;
  /** AudioContext 实际采样率。 */
  readonly sourceRate: number;
}): Float32Array {
  if (input.sourceRate === TARGET_SAMPLE_RATE || input.samples.length === 0) return input.samples;

  const ratio = input.sourceRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(input.samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(low + 1, input.samples.length - 1);
    const frac = srcIdx - low;
    let v0 = 0;
    const raw0 = input.samples[low];
    if (raw0 !== undefined) {
      v0 = raw0;
    }
    let v1 = 0;
    const raw1 = input.samples[high];
    if (raw1 !== undefined) {
      v1 = raw1;
    }
    out[i] = v0 + (v1 - v0) * frac;
  }
  return out;
}

/**
 * 安全拼接既有草稿正文与新语音段（绝不吞字或覆盖既有内容）。
 * @param input 基础草稿与新识别片段。
 * @returns 拼合后的草稿全文。
 */
function joinDraftText(input: { readonly base: string; readonly addition: string }): string {
  const cleanAdd = input.addition.trim();
  if (cleanAdd.length === 0) return input.base;

  const trimmedBase = input.base.trimEnd();
  if (trimmedBase.length === 0) return cleanAdd;

  return `${trimmedBase} ${cleanAdd}`;
}

/**
 * 从未知事件字段提取纯字符串。
 * @param val 未知字段值。
 * @returns 字符串（非字符串返回空串）。
 */
function readTextVal(val: unknown): string {
  if (typeof val === 'string') return val;

  return '';
}

/**
 * 渲染固定在聊天框下方的语音输入开关与实时转写状态胶囊。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx（通过 ChatComposerPanel.voiceSlot 注入）。
 * @param props 草稿、变更回调、当前机器人 ID 与禁用状态。
 * @returns 语音开关与状态提示 JSX 元素。
 */
export function ComposerVoiceDock(props: ComposerVoiceDockProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 维护麦克风采集、WS 连接与「只增不删」草稿同步锚点
  //==========================================================
  const [listening, setListening] = react.useState<boolean>(false);
  const [connecting, setConnecting] = react.useState<boolean>(false);
  const [statusHint, setStatusHint] = react.useState<string>('');

  const draftRef = react.useRef<string>(props.draft);
  const committedDraftRef = react.useRef<string>(props.draft);
  const livePartialRef = react.useRef<string>('');
  const lastWrittenByVoiceRef = react.useRef<string>(props.draft);
  const onChangeDraftRef = react.useRef<(nextText: string) => void>(props.onChangeDraft);

  const wsRef = react.useRef<WebSocket | null>(null);
  const mediaStreamRef = react.useRef<MediaStream | null>(null);
  const audioCtxRef = react.useRef<AudioContext | null>(null);
  const processorRef = react.useRef<ScriptProcessorNode | null>(null);

  draftRef.current = props.draft;
  onChangeDraftRef.current = props.onChangeDraft;

  // 若用户在语音间隙手动编辑/清空/发送了输入框，同步基准草稿到最新用户文本，绝不强行写回已删内容。
  if (props.draft !== lastWrittenByVoiceRef.current) {
    committedDraftRef.current = props.draft;
    livePartialRef.current = '';
    lastWrittenByVoiceRef.current = props.draft;
  }

  /** 将最新转写文本写入共享输入框草稿并刷新语音写入快照。 */
  const applyVoiceDraft = react.useCallback((nextText: string): void => {
    lastWrittenByVoiceRef.current = nextText;
    draftRef.current = nextText;
    onChangeDraftRef.current(nextText);
  }, []);

  /** 安全停麦并锁定当前已识别词句进草稿（绝不丢弃未定片段）。 */
  const stopDictation = react.useCallback((): void => {
    if (processorRef.current !== null) {
      processorRef.current.disconnect();
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (audioCtxRef.current !== null) {
      void audioCtxRef.current.close();
      audioCtxRef.current = null;
    }
    if (mediaStreamRef.current !== null) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.stop();
      }
      mediaStreamRef.current = null;
    }

    if (livePartialRef.current.trim().length > 0) {
      const locked = joinDraftText({
        base: committedDraftRef.current,
        addition: livePartialRef.current,
      });
      committedDraftRef.current = locked;
      livePartialRef.current = '';
      applyVoiceDraft(locked);
    }

    const activeWs = wsRef.current;
    wsRef.current = null;
    if (activeWs !== null) {
      if (activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(JSON.stringify({ type: 'flush' }));
        window.setTimeout(() => activeWs.close(), FLUSH_CLOSE_DELAY_MS);
      }
      if (activeWs.readyState !== WebSocket.OPEN) {
        activeWs.close();
      }
    }

    setListening(false);
    setConnecting(false);
    setStatusHint('');
  }, [applyVoiceDraft]);

  react.useEffect(() => {
    return () => {
      stopDictation();
    };
  }, [stopDictation]);

  //==========================================================
  //  2. 建立纯听写模式 WS 连接并将麦克风 PCM 流推至本地 ASR
  //==========================================================
  const startDictation = async (): Promise<void> => {
    if (props.disabled || listening || connecting) return;

    if (navigator.mediaDevices === undefined || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      void antdMsg.warning('当前环境不支持麦克风采集，请直接打字或使用支持麦克风的浏览器');
      return;
    }

    committedDraftRef.current = draftRef.current;
    livePartialRef.current = '';
    lastWrittenByVoiceRef.current = draftRef.current;
    setConnecting(true);
    setStatusHint('连接语音引擎…');

    const ws = new WebSocket(buildDictateWsUrl({ botId: props.botId }));
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      try {
        const data = JSON.parse(String(ev.data)) as Record<string, unknown>;
        const msgType = readTextVal(data.type);
        if (msgType === 'ready') {
          if (data.asrAvailable !== true) {
            const reason = readTextVal(data.asrReason);
            let warnMsg = '本地语音引擎暂未就绪';
            if (reason.length > 0) {
              warnMsg = reason;
            }
            void antdMsg.warning(warnMsg);
            stopDictation();
          }
          return;
        }
        if (msgType === 'partial') {
          const partial = readTextVal(data.text);
          livePartialRef.current = partial;
          const combined = joinDraftText({
            base: committedDraftRef.current,
            addition: partial,
          });
          applyVoiceDraft(combined);
          return;
        }
        if (msgType === 'final') {
          const finalSeg = readTextVal(data.text);
          if (finalSeg.trim().length > 0) {
            const nextBase = joinDraftText({
              base: committedDraftRef.current,
              addition: finalSeg,
            });
            committedDraftRef.current = nextBase;
            livePartialRef.current = '';
            applyVoiceDraft(nextBase);
          }
        }
      } catch {
        // 忽略无效推送帧
      }
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        stopDictation();
      }
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (wsRef.current !== ws) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return;
      }
      mediaStreamRef.current = stream;
      const audioCtx = new window.AudioContext();
      audioCtxRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(AUDIO_BUFFER_SIZE, 1, 1);
      processorRef.current = processor;

      processor.onaudioprocess = (audioEvent) => {
        if (wsRef.current === null || wsRef.current.readyState !== WebSocket.OPEN) return;

        const inputChan = audioEvent.inputBuffer.getChannelData(0);
        const pcm16k = resampleTo16k({ samples: inputChan, sourceRate: audioCtx.sampleRate });
        const copyBuf = new Float32Array(pcm16k.length);
        copyBuf.set(pcm16k);
        wsRef.current.send(copyBuf.buffer);
      };

      source.connect(processor);
      processor.connect(audioCtx.destination);
      setConnecting(false);
      setListening(true);
      setStatusHint('语音输入中…（仅您可删除）');
    } catch {
      stopDictation();
      void antdMsg.warning('未能开启麦克风权限');
    }
  };

  //==========================================================
  //  3. 渲染输入框左下角语音输入触发按钮与即时收音状态提示
  //==========================================================
  const handleToggle = (): void => {
    if (listening || connecting) {
      stopDictation();
      return;
    }
    void startDictation();
  };

  let btnLabel = '语音输入';
  let btnIcon = <antdIcons.AudioOutlined />;
  let tooltipText = '开启实时语音输入（文字追加进输入框，绝不自动删除，最高撑高至内容区 30%）';
  if (connecting) {
    btnLabel = '连接中…';
  }
  if (listening) {
    btnLabel = '暂停语音';
    btnIcon = <antdIcons.AudioMutedOutlined />;
    tooltipText = '点击暂停语音收音（已识别文字全部保留在输入框）';
  }

  return (
    <span className="jb-composer-voice-dock">
      <antd.Tooltip title={tooltipText}>
        <button
          type="button"
          className="jb-composer-tool-btn jb-composer-voice-btn"
          data-active={listening || connecting}
          disabled={props.disabled}
          aria-label={btnLabel}
          onClick={handleToggle}
        >
          {btnIcon}
          <span>{btnLabel}</span>
        </button>
      </antd.Tooltip>

      {(listening || connecting) && statusHint.length > 0 && (
        <span className="jb-composer-voice-pill" role="status">
          <span className="jb-composer-voice-pill__dot" aria-hidden="true" />
          <span>{statusHint}</span>
        </span>
      )}
    </span>
  );
}
