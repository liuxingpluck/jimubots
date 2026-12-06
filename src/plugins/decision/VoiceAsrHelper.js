// @ts-check
/**
 * 积木 AI 本地流式语音识别辅助模块（归属 decision 插件目录）：
 * 1. 基于当前运行数据根目录动态推导宿主机 `sherpa-onnx-node` 原生库与双语 Streaming Zipformer 模型路径；
 * 2. 使用磁盘真实模块路径构造 createRequire，兼容 `bun build --compile` 单文件服务端构建；
 * 3. 核心导出：createVoiceAsrStream / getVoiceAsrCapabilityStatus。
 */
import * as fs from 'node:fs';
import * as moduleMod from 'node:module';
import * as path from 'node:path';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 流式识别采样率（Hz）。 */
const SAMPLE_RATE_HZ = 16_000;

/**
 * sherpa-onnx 在线识别流句柄结构。
 * @typedef {Object} SherpaOnlineStream
 * @property {(input: { readonly sampleRate: number, readonly samples: Float32Array }) => void} acceptWaveform
 * @property {() => void} [free]
 */

/**
 * sherpa-onnx 在线识别器实例结构。
 * @typedef {Object} SherpaOnlineRecognizer
 * @property {() => SherpaOnlineStream} createStream
 * @property {(stream: SherpaOnlineStream) => boolean} isReady
 * @property {(stream: SherpaOnlineStream) => void} decode
 * @property {(stream: SherpaOnlineStream) => { readonly text?: string }} getResult
 * @property {(stream: SherpaOnlineStream) => boolean} isEndpoint
 * @property {(stream: SherpaOnlineStream) => void} reset
 */

/**
 * 懒加载缓存的 OnlineRecognizer 单例实例。
 * @type {SherpaOnlineRecognizer | undefined}
 */
let cachedRecognizer;

/** 最近一次识别器初始化失败原因文本。 */
let cachedInitError = '';

/**
 * 基于环境变量或运行时数据根目录动态推导 sherpa-onnx 模块入口与双语声学模型目录。
 * @param {string} resourcesRoot 当前运行时数据根目录绝对路径。
 * @returns {{ readonly sherpaModulePath: string, readonly modelDir: string }} 推导路径集合。
 */
function 推导本地语音资源路径(resourcesRoot) {
  let sherpaModulePath = '';
  const envSherpaDir = process.env.JIMUBOTS_SHERPA_DIR;
  if (typeof envSherpaDir === 'string' && envSherpaDir.trim().length > 0) {
    sherpaModulePath = path.join(envSherpaDir.trim(), 'sherpa-onnx.js');
  }
  if (sherpaModulePath.length === 0) {
    sherpaModulePath = path.resolve(
      resourcesRoot,
      '..',
      'jmbotsData',
      'program',
      'sherpa-onnx',
      'sherpa-onnx-node',
      'sherpa-onnx.js',
    );
  }

  let modelDir = '';
  const envModelDir = process.env.JIMUBOTS_ASR_MODEL_DIR;
  if (typeof envModelDir === 'string' && envModelDir.trim().length > 0) {
    modelDir = envModelDir.trim();
  }
  if (modelDir.length === 0) {
    modelDir = path.resolve(
      resourcesRoot,
      '..',
      '..',
      'models',
      'jmbots-voice',
      'asr',
      'streaming-zipformer-bilingual-zh-en',
    );
  }
  return { sherpaModulePath, modelDir };
}

/**
 * 校验本地 ASR 原生模块与声学模型文件是否全部存在。
 * @param {{ readonly sherpaModulePath: string, readonly modelDir: string }} paths 推导后的模块与模型路径。
 * @returns {{ readonly ready: boolean, readonly reason: string }} 就绪标记与缺失提示。
 */
function 检查本地模型文件(paths) {
  if (!fs.existsSync(paths.sherpaModulePath)) {
    return { ready: false, reason: '本地语音引擎 sherpa-onnx 未安装' };
  }
  const requiredFiles = [
    path.join(paths.modelDir, 'encoder-epoch-99-avg-1.int8.onnx'),
    path.join(paths.modelDir, 'decoder-epoch-99-avg-1.onnx'),
    path.join(paths.modelDir, 'joiner-epoch-99-avg-1.int8.onnx'),
    path.join(paths.modelDir, 'tokens.txt'),
  ];
  for (const filePath of requiredFiles) {
    if (!fs.existsSync(filePath)) {
      return { ready: false, reason: '本地双语流式语音模型文件缺失' };
    }
  }
  return { ready: true, reason: '' };
}

/**
 * 懒加载并初始化全局单例 sherpa-onnx OnlineRecognizer。
 * @param {string} resourcesRoot 当前运行时数据根目录绝对路径。
 * @returns {SherpaOnlineRecognizer | undefined} 识别器实例或 undefined。
 */
function 获取流式识别器(resourcesRoot) {
  if (cachedRecognizer !== undefined) return cachedRecognizer;

  const paths = 推导本地语音资源路径(resourcesRoot);
  const check = 检查本地模型文件(paths);
  if (!check.ready) {
    cachedInitError = check.reason;
    return undefined;
  }

  try {
    // 直接从宿主机真实路径构造 require，避免打包后 $bunfs 找不到磁盘 .node 动态库。
    const hostRequire = moduleMod.createRequire(paths.sherpaModulePath);
    /** 加载到的 sherpa-onnx 模块导出对象 @type {Record<string, unknown>} */
    const sherpa = recordUtils.toPlainObject(hostRequire('./sherpa-onnx.js'));
    if (typeof sherpa.OnlineRecognizer !== 'function') {
      cachedInitError = 'sherpa-onnx 缺少 OnlineRecognizer 导出';
      return undefined;
    }
    const RecognizerCtor = /** @type {new (cfg: Record<string, unknown>) => SherpaOnlineRecognizer} */ (
      sherpa.OnlineRecognizer
    );

    const recognizerConfig = {
      featConfig: { sampleRate: SAMPLE_RATE_HZ, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: path.join(paths.modelDir, 'encoder-epoch-99-avg-1.int8.onnx'),
          decoder: path.join(paths.modelDir, 'decoder-epoch-99-avg-1.onnx'),
          joiner: path.join(paths.modelDir, 'joiner-epoch-99-avg-1.int8.onnx'),
        },
        tokens: path.join(paths.modelDir, 'tokens.txt'),
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
      decodingMethod: 'greedy_search',
      enableEndpoint: 1,
      rule1MinTrailingSilence: 2.0,
      rule2MinTrailingSilence: 1.2,
      rule3MinUtteranceLength: 20,
    };

    cachedRecognizer = new RecognizerCtor(recognizerConfig);
    cachedInitError = '';
    return cachedRecognizer;
  } catch (err) {
    cachedInitError = `本地语音引擎加载失败：${recordUtils.getErrorMessage(err)}`;
    return undefined;
  }
}

/**
 * 查询当前本机离线语音识别就绪状态（绝不泄露宿主机绝对路径）。
 * 调用方：src/plugins/ch_web_api/VoiceDecisionRoutes.js。
 * @param {string} resourcesRoot 当前运行时数据根目录绝对路径。
 * @returns {{ readonly available: boolean, readonly reason: string }} 可用状态摘要。
 */
export function getVoiceAsrCapabilityStatus(resourcesRoot) {
  const paths = 推导本地语音资源路径(resourcesRoot);
  const check = 检查本地模型文件(paths);
  if (!check.ready) {
    return { available: false, reason: check.reason };
  }
  if (cachedInitError.length > 0) {
    return { available: false, reason: cachedInitError };
  }
  return { available: true, reason: '' };
}

/**
 * 为单条 WebSocket 语音连接创建独立的实时流式 ASR 解码器会话。
 * 调用方：src/plugins/ch_web_api/VoiceDecisionRoutes.js。
 * @param {string} resourcesRoot 当前运行时数据根目录绝对路径。
 * @returns {{
 *   readonly available: boolean,
 *   readonly reason: string,
 *   readonly feedPcmFloat32: (input: { readonly samples: Float32Array }) => string,
 *   readonly getText: () => string,
 *   readonly isEndpoint: () => boolean,
 *   readonly reset: () => void,
 *   readonly free: () => void,
 * }} 流式语音识别器操控句柄。
 */
export function createVoiceAsrStream(resourcesRoot) {
  const noop = {
    available: false,
    reason: '',
    feedPcmFloat32: () => '',
    getText: () => '',
    isEndpoint: () => false,
    reset: () => {},
    free: () => {},
  };

  const recognizer = 获取流式识别器(resourcesRoot);
  if (recognizer === undefined) {
    return { ...noop, reason: cachedInitError };
  }

  /** @type {SherpaOnlineStream | undefined} */
  let stream = recognizer.createStream();
  let freed = false;                                                           // 是否已释放底层流资源标记

  const readCurrentText = () => {
    if (freed || stream === undefined) return '';
    try {
      const res = recognizer.getResult(stream);
      if (typeof res.text === 'string') {
        return res.text.trim();
      }
    } catch {
      return '';
    }
    return '';
  };

  return {
    available: true,
    reason: '',
    feedPcmFloat32: (input) => {
      if (freed || stream === undefined || input.samples.length === 0) return '';
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE_HZ, samples: input.samples });
      while (recognizer.isReady(stream)) {
        recognizer.decode(stream);
      }
      return readCurrentText();
    },
    getText: () => readCurrentText(),
    isEndpoint: () => {
      if (freed || stream === undefined) return false;
      return recognizer.isEndpoint(stream) === true;
    },
    reset: () => {
      if (freed || stream === undefined) return;
      recognizer.reset(stream);
    },
    free: () => {
      if (freed) return;
      freed = true;
      try {
        if (stream !== undefined && typeof stream.free === 'function') {
          stream.free();
        }
      } catch {
        // 忽略重复释放错误
      }
      stream = undefined;
    },
  };
}
