/**
 * 本机回环视觉 Sidecar（vision-rs v0.2.0）安全客户端：
 * 1. 严格白名单限定仅允许 `http:` + `127.0.0.1` / `::1` / `localhost`，拒绝一切非回环地址、非 `http:` 协议、
 *    内嵌账密、查询串、片段符及本机运维端口段，彻底杜绝 SSRF；
 * 2. 经 `NetProxy.fetchLoopbackDirect` 直连回环并禁用 3xx 跳转，避免环境 `HTTP_PROXY` 劫持本机视觉服务；
 * 3. 健康探测默认 1500ms、图像识别默认 8000ms 超时，Sidecar 未启动时返回结构化 `{ available: false, reason: 'offline' }`，
 *    绝不抛出未捕获异常影响平台启动与主服务运行；
 * 4. 严格对齐 `vision-rs` 协议 6 个端点与 `#783` 单对象入参规范。
 */
import * as checks from '../../utils/Checks.ts';
import * as netProxy from '../../utils/NetProxy.ts';
import * as security from '../../utils/Security.ts';

/** 本机视觉 Sidecar 默认监听基址。 */
export const DEFAULT_VISION_BASE_URL = 'http://127.0.0.1:30198';

/** 视觉 Sidecar 健康探测默认超时毫秒数。 */
export const DEFAULT_VISION_HEALTH_TIMEOUT_MS = 1500;

/** 视觉 Sidecar 帧上传与匹配请求默认超时毫秒数。 */
export const DEFAULT_VISION_REQUEST_TIMEOUT_MS = 8000;

/** 读取视觉 Sidecar HTTP 响应体的最大字节上限（16 MiB，对齐 sidecar 协议报文上限）。 */
const MAX_VISION_RESPONSE_BYTES = 16 * 1024 * 1024;

/** 严格允许的本机回环主机白名单（禁止 127.0.0.2、0.0.0.0、局域网与任意公网域名）。 */
const ALLOWED_VISION_HOSTS = new Set<string>(['127.0.0.1', '::1', 'localhost']);

/** 禁止视觉客户端连接的本机运维端口区间（30085~30089 与 30185~30189）。 */
const BLOCKED_OPS_PORT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [30085, 30089],    /** 历史代际本机运维保留端口段 */
  [30185, 30189],    /** JimuBots 主服务与伴生运维端口段 */
];

/** 识别托管程序配置中的视觉 Sidecar 名称白名单（小写匹配）。 */
const VISION_PROGRAM_NAMES = new Set<string>(['vision-rs', 'vision-sidecar']);

/** 协议支持的 RAW 像素格式枚举。 */
export type VisionRawFormat = 'rgb8' | 'rgba8' | 'bgr8' | 'bgra8' | 'gray8';

/** 协议支持的单色/多色匹配模式枚举。 */
export type VisionSearchMode = 'first' | 'best' | 'all';

/** 协议支持的模板匹配相似度度量方式枚举。 */
export type VisionTemplateMetric = 'rgb_ncc' | 'gray_ncc' | 'rgb_sad' | 'gray_sad';

/** 协议支持的模板透明掩码模式枚举。 */
export type VisionTransparentMode = 'none' | 'auto_corners' | 'key_color' | 'alpha';

/** 矩形感兴趣区域（ROI，左闭右开，宽高须为正整数）。 */
export interface VisionRoi {
  readonly x: number;         /** 区域左上角 X 坐标 */
  readonly y: number;         /** 区域左上角 Y 坐标 */
  readonly width: number;     /** 区域宽度（正整数） */
  readonly height: number;    /** 区域高度（正整数） */
}

/** 本地 RAW 像素文件输入描述（对齐协议 `raw` / `template_raw`）。 */
export interface VisionRawImageSource {
  readonly path: string;               /** 本地 RAW 像素文件路径 */
  readonly width: number;              /** 图像像素宽度 */
  readonly height: number;             /** 图像像素高度 */
  readonly format: VisionRawFormat;    /** 像素通道排列格式 */
}

/** 多点找色相对偏移项描述（对齐协议 `offsets` 对象数组项）。 */
export interface VisionMultiColorOffset {
  readonly dx: number;            /** 相对主点的水平偏移 */
  readonly dy: number;            /** 相对主点的垂直偏移 */
  readonly color: string;         /** 目标颜色表达式 */
  readonly tolerance?: string;    /** 可选逐通道容差（如 `050505`） */
}

/** 通用源图输入字段（查询端点 `frameId` / `data` / `path` / `raw` 四选一互斥）。 */
export interface VisionFrameSourceInput {
  readonly frameId?: string;                /** Sidecar LRU 缓存帧 ID（与 data/path/raw 互斥） */
  readonly data?: string;                   /** PNG/JPEG/BMP 的 Base64 字符串或 Data URI */
  readonly path?: string;                   /** 本机可读图片文件路径 */
  readonly raw?: VisionRawImageSource;      /** 本机 RAW 像素文件描述 */
}

/** 解析视觉 Sidecar 基址的单对象入参（遵循 `#783` 规范）。 */
export interface ResolveVisionBaseUrlInput {
  readonly explicitUrl?: string;                              /** 显式配置的视觉服务地址 */
  readonly envUrl?: string;                                   /** 环境变量 `JIMUBOTS_VISION_URL` 值 */
  readonly programs?: readonly checks.ProgramItemConfig[];    /** `config.yaml` 中配置的托管程序列表 */
}

/** 构造 `VisionSidecarClient` 的单对象入参（遵循 `#783` 规范）。 */
export interface VisionSidecarClientOptions {
  readonly baseUrl?: string;             /** 视觉服务回环基址（默认 http://127.0.0.1:30198） */
  readonly healthTimeoutMs?: number;     /** 健康探测超时毫秒数（默认 1500） */
  readonly requestTimeoutMs?: number;    /** 帧上传与匹配请求超时毫秒数（默认 8000） */
}

/** `getHealth` 单对象入参（遵循 `#783` 规范）。 */
export interface VisionHealthInput {
  readonly timeoutMs?: number;       /** 可选覆盖本次健康探测超时毫秒数 */
  readonly signal?: AbortSignal;     /** 可选外部中止信号 */
}

/** `getHealth` 结构化响应结果（离线时永不抛错，返回 `available: false`）。 */
export interface VisionHealthResult {
  readonly available: boolean;       /** 视觉服务是否在线且引擎核验通过 */
  readonly baseUrl: string;          /** 规范化后的本机回环基址 */
  readonly version: string;          /** vision-rs 构建版本号 */
  readonly engine: string;           /** 引擎标识（健康时固定为 vision-rs） */
  readonly cachedFrames: number;     /** 当前 LRU 内存缓存帧数量 */
  readonly latencyMs: number;        /** 本次探测往返耗时（毫秒） */
  readonly reason?: string;          /** 不可用时的结构化原因编码（如 offline / timeout / invalid_url） */
  readonly error?: string;           /** 可选不可用时的可读错误说明（如非法回环地址拦截提示） */
}

/** `registerFrame` 单对象入参（`data` / `path` / `raw` 三选一互斥，遵循 `#783` 规范）。 */
export interface VisionRegisterFrameInput {
  readonly data?: string;                   /** PNG/JPEG/BMP 的 Base64 字符串或 Data URI */
  readonly path?: string;                   /** 本机可读图片文件路径 */
  readonly raw?: VisionRawImageSource;      /** 本机 RAW 像素文件描述 */
  readonly timeoutMs?: number;              /** 可选覆盖本次请求超时毫秒数 */
  readonly signal?: AbortSignal;            /** 可选外部中止信号 */
}

/** `findColor` 单对象入参（遵循 `#783` 规范）。 */
export interface VisionFindColorInput extends VisionFrameSourceInput {
  readonly color: string;              /** 目标颜色表达式（如 `#FF2200-050505`） */
  readonly roi?: VisionRoi;            /** 可选感兴趣区域 */
  readonly sim?: number;               /** 可选相似度阈值（0~1） */
  readonly dir?: number;               /** 可选扫描方向（0~8） */
  readonly stepX?: number;             /** 可选水平采样步长（正整数） */
  readonly stepY?: number;             /** 可选垂直采样步长（正整数） */
  readonly mode?: VisionSearchMode;    /** 可选返回模式（first / best / all） */
  readonly maxResults?: number;        /** 可选最大返回结果数 */
  readonly timeoutMs?: number;         /** 可选覆盖本次请求超时毫秒数 */
  readonly signal?: AbortSignal;       /** 可选外部中止信号 */
}

/** `findMultiColor` 单对象入参（遵循 `#783` 规范）。 */
export interface VisionFindMultiColorInput extends VisionFrameSourceInput {
  readonly first: string;                                           /** 主点目标颜色表达式 */
  readonly offsets: string | readonly VisionMultiColorOffset[];     /** 相对偏移点列表或紧凑表达式 */
  readonly roi?: VisionRoi;                                         /** 可选感兴趣区域 */
  readonly sim?: number;                                            /** 可选相似度阈值（0~1） */
  readonly dir?: number;                                            /** 可选扫描方向（0~8） */
  readonly stepX?: number;                                          /** 可选水平采样步长（正整数） */
  readonly stepY?: number;                                          /** 可选垂直采样步长（正整数） */
  readonly mode?: VisionSearchMode;                                 /** 可选返回模式（first / best / all） */
  readonly maxResults?: number;                                     /** 可选最大返回结果数 */
  readonly timeoutMs?: number;                                      /** 可选覆盖本次请求超时毫秒数 */
  readonly signal?: AbortSignal;                                    /** 可选外部中止信号 */
}

/** `colorRatio` 单对象入参（遵循 `#783` 规范）。 */
export interface VisionColorRatioInput extends VisionFrameSourceInput {
  readonly color: string;            /** 目标颜色表达式 */
  readonly roi?: VisionRoi;          /** 可选感兴趣区域 */
  readonly sim?: number;             /** 可选相似度阈值（0~1） */
  readonly stepX?: number;           /** 可选水平采样步长（正整数） */
  readonly stepY?: number;           /** 可选垂直采样步长（正整数） */
  readonly timeoutMs?: number;       /** 可选覆盖本次请求超时毫秒数 */
  readonly signal?: AbortSignal;     /** 可选外部中止信号 */
}

/** `findTemplate` 单对象入参（遵循 `#783` 规范）。 */
export interface VisionFindTemplateInput extends VisionFrameSourceInput {
  readonly templateData?: string;                  /** 模板图片 Base64 数据（与 templatePath/templateRaw 互斥） */
  readonly templatePath?: string;                  /** 模板本地图片路径（与 templateData/templateRaw 互斥） */
  readonly templateRaw?: VisionRawImageSource;     /** 模板 RAW 像素文件描述 */
  readonly roi?: VisionRoi;                        /** 可选感兴趣区域 */
  readonly threshold?: number;                     /** 可选匹配阈值（默认 0.85） */
  readonly nmsIou?: number;                        /** 可选重叠框抑制 IoU 阈值（默认 0.3） */
  readonly maxResults?: number;                    /** 可选最大候选数量（默认 100） */
  readonly scales?: readonly number[];             /** 可选多尺度系数列表（默认 [1.0]） */
  readonly metric?: VisionTemplateMetric;          /** 可选匹配度量算法 */
  readonly transparent?: VisionTransparentMode;    /** 可选透明掩码模式 */
  readonly transparentColor?: string;              /** 可选 `key_color` 模式透明色值 */
  readonly minAlpha?: number;                      /** 可选 `alpha` 模式最小不透明度（默认 128） */
  readonly usePyramid?: boolean;                   /** 可选是否启用图像金字塔加速 */
  readonly sadPrescreen?: boolean;                 /** 可选是否启用 SAD 粗筛 */
  readonly timeoutMs?: number;                     /** 可选覆盖本次请求超时毫秒数 */
  readonly signal?: AbortSignal;                   /** 可选外部中止信号 */
}

/** 视觉操作失败或离线降级的统一结构。 */
export interface VisionFailureResult {
  readonly ok: false;              /** 请求失败标志 */
  readonly available: boolean;     /** 服务是否可达（离线/超时为 false，业务 4xx/5xx 为 true） */
  readonly statusCode?: number;    /** 可选 Sidecar HTTP 状态码 */
  readonly code?: number;          /** 可选 Sidecar 协议数字错误码（如 4000 / 4100） */
  readonly reason?: string;        /** 可选失败原因编码（如 offline / timeout） */
  readonly error: string;          /** 中文或协议可读错误说明 */
  readonly latencyMs: number;      /** 本次往返耗时（毫秒） */
}

/** `registerFrame` 成功响应结构。 */
export interface VisionRegisterFrameSuccess {
  readonly ok: true;                /** 上传成功标志 */
  readonly available: true;         /** 服务在线标志 */
  readonly frameId: string;         /** Sidecar 分配的不透明缓存帧 ID */
  readonly width: number;           /** 解码后源图宽度 */
  readonly height: number;          /** 解码后源图高度 */
  readonly createdMs: number;       /** 入缓存时的 Unix 毫秒时间戳 */
  readonly cachedFrames: number;    /** 当前缓存帧总数 */
  readonly elapsedMs: number;       /** Sidecar 内部处理耗时（毫秒） */
  readonly latencyMs: number;       /** 客户端往返耗时（毫秒） */
}

/** `registerFrame` 返回联合类型。 */
export type VisionRegisterFrameResult = VisionRegisterFrameSuccess | VisionFailureResult;

/** 单色查找单条命中记录。 */
export interface VisionColorMatch {
  readonly x: number;                                 /** 命中像素相对源图左上角的 X 坐标 */
  readonly y: number;                                 /** 命中像素相对源图左上角的 Y 坐标 */
  readonly rgb: readonly [number, number, number];    /** 命中像素实际 RGB 三通道值 */
  readonly score: number;                             /** 命中相似度得分 */
}

/** `findColor` 成功响应结构。 */
export interface VisionFindColorSuccess {
  readonly ok: true;                                 /** 查找成功标志 */
  readonly available: true;                          /** 服务在线标志 */
  readonly command: 'find-color';                    /** 协议命令标识 */
  readonly matches: readonly VisionColorMatch[];     /** 命中像素列表 */
  readonly count: number;                            /** 命中总数 */
  readonly cacheHit: boolean;                        /** 是否命中 Sidecar 帧缓存 */
  readonly elapsedMs: number;                        /** Sidecar 内部耗时（毫秒） */
  readonly latencyMs: number;                        /** 客户端往返耗时（毫秒） */
}

/** `findColor` 返回联合类型。 */
export type VisionFindColorResult = VisionFindColorSuccess | VisionFailureResult;

/** 多点找色单条命中记录。 */
export interface VisionMultiColorMatch {
  readonly x: number;                 /** 主点相对源图左上角的 X 坐标 */
  readonly y: number;                 /** 主点相对源图左上角的 Y 坐标 */
  readonly matchedOffsets: number;    /** 实际命中的偏移点数量 */
  readonly totalOffsets: number;      /** 配置的偏移点总数 */
  readonly score: number;             /** 综合相似度得分 */
}

/** `findMultiColor` 成功响应结构。 */
export interface VisionFindMultiColorSuccess {
  readonly ok: true;                                      /** 查找成功标志 */
  readonly available: true;                               /** 服务在线标志 */
  readonly command: 'find-multi-color';                   /** 协议命令标识 */
  readonly matches: readonly VisionMultiColorMatch[];     /** 命中图案列表 */
  readonly count: number;                                 /** 命中总数 */
  readonly cacheHit: boolean;                             /** 是否命中 Sidecar 帧缓存 */
  readonly elapsedMs: number;                             /** Sidecar 内部耗时（毫秒） */
  readonly latencyMs: number;                             /** 客户端往返耗时（毫秒） */
}

/** `findMultiColor` 返回联合类型。 */
export type VisionFindMultiColorResult = VisionFindMultiColorSuccess | VisionFailureResult;

/** `colorRatio` 成功响应结构。 */
export interface VisionColorRatioSuccess {
  readonly ok: true;                  /** 统计成功标志 */
  readonly available: true;           /** 服务在线标志 */
  readonly command: 'color-ratio';    /** 协议命令标识 */
  readonly matchedPixels: number;     /** 命中目标颜色的采样像素数 */
  readonly totalPixels: number;       /** 参与统计的总采样像素数 */
  readonly ratio: number;             /** 颜色占比（0~1） */
  readonly cacheHit: boolean;         /** 是否命中 Sidecar 帧缓存 */
  readonly elapsedMs: number;         /** Sidecar 内部耗时（毫秒） */
  readonly latencyMs: number;         /** 客户端往返耗时（毫秒） */
}

/** `colorRatio` 返回联合类型。 */
export type VisionColorRatioResult = VisionColorRatioSuccess | VisionFailureResult;

/** 模板匹配单条命中记录。 */
export interface VisionTemplateMatch {
  readonly x: number;               /** 匹配框在源图中的左上角 X 坐标 */
  readonly y: number;               /** 匹配框在源图中的左上角 Y 坐标 */
  readonly width: number;           /** 按 matchedScale 缩放后的匹配框宽度 */
  readonly height: number;          /** 按 matchedScale 缩放后的匹配框高度 */
  readonly matchedScale: number;    /** 命中的尺度系数 */
  readonly score: number;           /** 模板匹配相似度得分 */
}

/** `findTemplate` 成功响应结构。 */
export interface VisionFindTemplateSuccess {
  readonly ok: true;                                    /** 匹配成功标志 */
  readonly available: true;                             /** 服务在线标志 */
  readonly command: 'find-image';                       /** 协议命令标识（find-template 返回 find-image） */
  readonly matches: readonly VisionTemplateMatch[];     /** 候选匹配框列表 */
  readonly count: number;                               /** 命中总数 */
  readonly cacheHit: boolean;                           /** 是否命中 Sidecar 帧缓存 */
  readonly elapsedMs: number;                           /** Sidecar 内部耗时（毫秒） */
  readonly latencyMs: number;                           /** 客户端往返耗时（毫秒） */
}

/** `findTemplate` 返回联合类型。 */
export type VisionFindTemplateResult = VisionFindTemplateSuccess | VisionFailureResult;

/** 单次内部 JSON HTTP 调用入参（遵循 `#783` 规范）。 */
interface SidecarJsonRequestInput {
  readonly method: 'GET' | 'POST';               /** HTTP 方法 */
  readonly endpointPath: string;                 /** 精确协议路径（无尾斜杠、无查询串） */
  readonly body?: Record<string, unknown>;       /** 可选 POST JSON 请求体 */
  readonly timeoutMs: number;                    /** 超时毫秒数 */
  readonly signal?: AbortSignal;                 /** 可选外部中止信号 */
}

/** 单次内部 HTTP 调用返回结果。 */
type SidecarRawResponse =
  | {
    readonly ok: true;                         /** HTTP 层已收到完整 JSON 响应 */
    readonly status: number;                   /** HTTP 状态码 */
    readonly data: Record<string, unknown>;    /** 解析后的 JSON 对象 */
    readonly latencyMs: number;                /** 本次往返耗时（毫秒） */
  }
  | {
    readonly ok: false;              /** 传输失败、超时或响应非法 */
    readonly available: boolean;     /** 远端是否可达 */
    readonly statusCode?: number;    /** 可选 HTTP 状态码 */
    readonly reason: string;         /** 结构化失败原因编码 */
    readonly error: string;          /** 可读错误说明 */
    readonly latencyMs: number;      /** 本次往返耗时（毫秒） */
  };

/**
 * 校验端口号是否命中 JimuBots 本机运维保留端口段。
 * @param portNum 待检端口号。
 * @returns 命中禁止端口段返回 true。
 */
function isBlockedOpsPort(portNum: number): boolean {
  for (const [low, high] of BLOCKED_OPS_PORT_RANGES) {
    if (portNum >= low && portNum <= high) return true;
  }
  return false;
}

/**
 * 剥离 IPv6 URL.hostname 外层方括号并规整为小写主机名。
 * @param rawHostname URL.hostname 原始文本。
 * @returns 清理后的小写主机名。
 */
function normalizeHostname(rawHostname: string): string {
  const lower = rawHostname.trim().toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) return lower.slice(1, -1);

  return lower;
}

/**
 * 严格校验视觉 Sidecar 基址：仅放行 `http:` + `127.0.0.1` / `::1` / `localhost`，
 * 拒绝一切非回环地址、非 `http:` 协议、账密、查询串、片段符、运维端口段与多余路径（彻底杜绝 SSRF）。
 * @param rawUrl 待校验的视觉服务地址或健康探活地址。
 * @returns 规范化后的回环 origin 基址（如 `http://127.0.0.1:30198`）。
 */
export function validateVisionBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new security.SecurityError('SEC-05', 400, '视觉 Sidecar 基址不能为空');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new security.SecurityError('SEC-05', 400, `非法的视觉 Sidecar URL：${trimmed}`);
  }

  if (parsed.protocol !== 'http:') {
    throw new security.SecurityError(
      'SEC-05',
      403,
      `视觉 Sidecar 仅允许 http: 回环协议，拒绝：${parsed.protocol}`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new security.SecurityError('SEC-05', 400, '视觉 Sidecar URL 禁止内嵌账号密码');
  }
  if (trimmed.includes('?') || parsed.search.length > 0 || trimmed.includes('#') || parsed.hash.length > 0) {
    throw new security.SecurityError('SEC-05', 400, '视觉 Sidecar URL 禁止携带查询串或片段符');
  }

  const cleanHost = normalizeHostname(parsed.hostname);
  if (!ALLOWED_VISION_HOSTS.has(cleanHost)) {
    throw new security.SecurityError(
      'SEC-05',
      403,
      `视觉 Sidecar 仅允许本机回环地址（127.0.0.1 / ::1 / localhost），拒绝：${parsed.hostname}`,
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  if (cleanPath.length > 0 && cleanPath !== '/health') {
    throw new security.SecurityError(
      'SEC-05',
      400,
      `视觉 Sidecar 基址仅允许根路径或 /health 探活路径，拒绝：${parsed.pathname}`,
    );
  }

  let portNum = 80;
  if (parsed.port.length > 0) {
    portNum = Number(parsed.port);
  }
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new security.SecurityError('SEC-05', 400, `视觉 Sidecar 端口非法：${parsed.port}`);
  }
  if (isBlockedOpsPort(portNum)) {
    throw new security.SecurityError(
      'SEC-05',
      403,
      `视觉 Sidecar 禁止指向本机运维保留端口段（30085~30089 / 30185~30189）：${String(portNum)}`,
    );
  }

  return parsed.origin;
}

/**
 * 从托管程序配置项中提取候选视觉 Sidecar 地址（优先 HTTP probe URL，其次 healthUrl / url / TCP 回环地址）。
 * @param program 命中的视觉托管程序配置项。
 * @returns 候选原始地址字符串或 undefined。
 */
function extractProgramVisionUrl(program: checks.ProgramItemConfig): string | undefined {
  if (program.probe !== undefined && program.probe.type === 'http' && program.probe.url.trim().length > 0) {
    return program.probe.url.trim();
  }
  if (typeof program.healthUrl === 'string' && program.healthUrl.trim().length > 0) {
    return program.healthUrl.trim();
  }
  if (typeof program.url === 'string' && program.url.trim().length > 0) return program.url.trim();

  if (program.probe !== undefined && program.probe.type === 'tcp' && program.probe.port > 0) {
    const rawHost = program.probe.host.trim();
    if (rawHost.length > 0) {
      if (rawHost.includes(':') && !rawHost.startsWith('[')) {
        return `http://[${rawHost}]:${String(program.probe.port)}`;
      }
      return `http://${rawHost}:${String(program.probe.port)}`;
    }
  }
  return undefined;
}

/**
 * 判断托管程序项是否满足 Probe-First Hybrid 条件：mode 为 managed 且配置了合法的 probe 或 healthUrl。
 * @param program 待检托管程序配置项。
 * @returns 可用于先探活识别返回 true。
 */
function hasManagedVisionProbe(program: checks.ProgramItemConfig): boolean {
  if (program.mode !== 'managed') return false;

  if (program.probe !== undefined) {
    if (program.probe.type === 'http' && program.probe.url.trim().length > 0) return true;

    if (program.probe.type === 'tcp' && program.probe.port > 0 && program.probe.host.trim().length > 0) {
      return true;
    }
  }
  return typeof program.healthUrl === 'string' && program.healthUrl.trim().length > 0;
}

/**
 * 按优先级解析并校验本机视觉 Sidecar 基址：
 * 1. 显式配置 `explicitUrl`；
 * 2. 环境变量 `JIMUBOTS_VISION_URL`；
 * 3. `programs` 中名为 `vision-rs` 或 `vision-sidecar` 且启用的探活地址（兼容 Probe-First Hybrid：
 *    当 `mode === 'managed'` 且配置了合法 `probe`/`healthUrl` 时，即便 `enabled === false` 亦纳入识别）；
 * 4. 默认 `http://127.0.0.1:30198`。
 * @param input 解析上下文单对象入参（遵循 `#783` 规范）。
 * @returns 已通过回环白名单校验的标准基址。
 */
export function resolveVisionBaseUrl(input: ResolveVisionBaseUrlInput): string {
  if (typeof input.explicitUrl === 'string' && input.explicitUrl.trim().length > 0) {
    return validateVisionBaseUrl(input.explicitUrl);
  }

  if (typeof input.envUrl === 'string' && input.envUrl.trim().length > 0) {
    return validateVisionBaseUrl(input.envUrl);
  }

  if (input.programs !== undefined) {
    for (const prog of input.programs) {
      if (!prog.enabled) {
        continue;
      }
      if (!VISION_PROGRAM_NAMES.has(prog.name.trim().toLowerCase())) {
        continue;
      }
      const candidate = extractProgramVisionUrl(prog);
      if (candidate !== undefined) return validateVisionBaseUrl(candidate);
    }
    for (const prog of input.programs) {
      if (prog.enabled) {
        continue;
      }
      if (!VISION_PROGRAM_NAMES.has(prog.name.trim().toLowerCase())) {
        continue;
      }
      if (!hasManagedVisionProbe(prog)) {
        continue;
      }
      const candidate = extractProgramVisionUrl(prog);
      if (candidate !== undefined) return validateVisionBaseUrl(candidate);
    }
  }

  return DEFAULT_VISION_BASE_URL;
}

/**
 * 将正数超时入参规整为正整数毫秒数。
 * @param rawValue 原始超时数值。
 * @param fallback 默认超时毫秒数。
 * @returns 有效正整数超时毫秒数。
 */
function normalizeTimeoutMs(rawValue: number | undefined, fallback: number): number {
  if (typeof rawValue === 'number' && Number.isFinite(rawValue) && rawValue > 0) {
    return Math.floor(rawValue);
  }
  return fallback;
}

/**
 * 安全读取带字节上限的 HTTP 响应体缓冲，防止异常响应撑爆内存。
 * @param response Fetch 响应对象。
 * @param maxBytes 允许最大字节数。
 * @returns 响应字节缓冲。
 */
async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = response.headers.get('content-length');
  if (lenHeader !== null && /^\d+$/u.test(lenHeader.trim())) {
    const declared = Number(lenHeader.trim());
    if (declared > maxBytes) {
      throw new Error(`视觉 Sidecar 响应体超过上限（${String(declared)} > ${String(maxBytes)} bytes）`);
    }
  }

  if (response.body === null) {
    const rawBuf = await response.arrayBuffer();
    const outBuf = Buffer.from(rawBuf);
    if (outBuf.byteLength > maxBytes) {
      throw new Error(`视觉 Sidecar 响应体超过上限（${String(outBuf.byteLength)} bytes）`);
    }
    return outBuf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) {
      break;
    }
    const chunk = step.value;
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`视觉 Sidecar 流式响应体超过上限（>${String(maxBytes)} bytes）`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 安全读取 JSON 字段中的有限数值，非法时返回缺省值。
 * @param value 未知字段值。
 * @param fallback 缺省数值。
 * @returns 有效数值。
 */
function getFiniteNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  return fallback;
}

/**
 * 将源图输入字段写入协议请求体并强制校验来源互斥（恰好选择一种来源）。
 * @param payload 待填充的协议 JSON 请求体。
 * @param source 源图输入字段。
 * @param allowFrameId 是否允许使用 `frameId`（`/v1/frames` 上传时禁止）。
 */
function assignFrameSourceToPayload(
  payload: Record<string, unknown>,
  source: VisionFrameSourceInput,
  allowFrameId: boolean,
): void {
  let count = 0;
  if (source.frameId !== undefined) {
    if (!allowFrameId) {
      throw new Error('上传帧接口 /v1/frames 禁止传入 frameId');
    }
    const trimmedId = source.frameId.trim();
    if (trimmedId.length === 0) {
      throw new Error('参数 frameId 不能为空字符串');
    }
    payload.frame_id = trimmedId;
    count += 1;
  }
  if (source.data !== undefined) {
    const trimmedData = source.data.trim();
    if (trimmedData.length === 0) {
      throw new Error('参数 data 不能为空字符串');
    }
    payload.data = trimmedData;
    count += 1;
  }
  if (source.path !== undefined) {
    const trimmedPath = source.path.trim();
    if (trimmedPath.length === 0) {
      throw new Error('参数 path 不能为空字符串');
    }
    payload.path = trimmedPath;
    count += 1;
  }
  if (source.raw !== undefined) {
    payload.raw = {
      path: source.raw.path,
      width: source.raw.width,
      height: source.raw.height,
      format: source.raw.format,
    };
    count += 1;
  }

  if (count === 0) {
    if (allowFrameId) {
      throw new Error('必须提供且仅提供一种源图输入：frameId、data、path 或 raw');
    }
    throw new Error('必须提供且仅提供一种上传源图输入：data、path 或 raw');
  }
  if (count > 1) {
    throw new Error('源图输入 frameId、data、path 与 raw 互斥，只能提供其中一种');
  }
}

/**
 * 将模板源字段写入协议请求体并强制校验模板来源互斥（恰好选择一种）。
 * @param payload 待填充的协议 JSON 请求体。
 * @param input 模板匹配入参对象。
 */
function assignTemplateSourceToPayload(
  payload: Record<string, unknown>,
  input: VisionFindTemplateInput,
): void {
  let count = 0;
  if (input.templateData !== undefined) {
    const trimmedData = input.templateData.trim();
    if (trimmedData.length === 0) {
      throw new Error('参数 templateData 不能为空字符串');
    }
    payload.template_data = trimmedData;
    count += 1;
  }
  if (input.templatePath !== undefined) {
    const trimmedPath = input.templatePath.trim();
    if (trimmedPath.length === 0) {
      throw new Error('参数 templatePath 不能为空字符串');
    }
    payload.template = trimmedPath;
    count += 1;
  }
  if (input.templateRaw !== undefined) {
    payload.template_raw = {
      path: input.templateRaw.path,
      width: input.templateRaw.width,
      height: input.templateRaw.height,
      format: input.templateRaw.format,
    };
    count += 1;
  }

  if (count === 0) {
    throw new Error('模板匹配必须提供且仅提供一种模板来源：templateData、templatePath 或 templateRaw');
  }
  if (count > 1) {
    throw new Error('模板来源 templateData、templatePath 与 templateRaw 互斥，只能提供其中一种');
  }
}

/**
 * 将可选 ROI 对象校验并写入协议请求体。
 * @param payload 待填充的协议 JSON 请求体。
 * @param roi 可选 ROI 对象。
 */
function assignOptionalRoi(payload: Record<string, unknown>, roi: VisionRoi | undefined): void {
  if (roi === undefined) return;

  payload.roi = {
    x: roi.x,
    y: roi.y,
    width: roi.width,
    height: roi.height,
  };
}

/**
 * 将底层 HTTP/Sidecar 错误响应归一化为结构化 `VisionFailureResult`。
 * @param status HTTP 状态码。
 * @param data 解析后的 JSON 错误体。
 * @param latencyMs 往返耗时（毫秒）。
 * @returns 结构化失败对象。
 */
function buildSidecarBusinessFailure(
  status: number,
  data: Record<string, unknown>,
  latencyMs: number,
): VisionFailureResult {
  let code: number | undefined;
  if (typeof data.code === 'number' && Number.isInteger(data.code)) {
    code = data.code;
  }
  let errorText = `视觉 Sidecar 返回错误（HTTP ${String(status)}）`;
  if (typeof data.error === 'string' && data.error.trim().length > 0) {
    errorText = data.error.trim();
  }
  return {
    ok: false,
    available: true,
    statusCode: status,
    ...(code !== undefined && { code }),
    reason: `http_${String(status)}`,
    error: errorText,
    latencyMs,
  };
}

/**
 * 解析单色查找协议响应中的 `matches` 数组。
 * @param rawMatches 协议原始 matches 字段。
 * @returns 强类型单色命中列表。
 */
function parseColorMatches(rawMatches: unknown): VisionColorMatch[] {
  if (!Array.isArray(rawMatches)) return [];

  const result: VisionColorMatch[] = [];
  for (const item of rawMatches) {
    if (!checks.isRecord(item)) {
      continue;
    }
    let rgb: readonly [number, number, number] = [0, 0, 0];
    if (Array.isArray(item.rgb) && item.rgb.length >= 3) {
      rgb = [
        getFiniteNumber(item.rgb[0], 0),
        getFiniteNumber(item.rgb[1], 0),
        getFiniteNumber(item.rgb[2], 0),
      ];
    }
    result.push({
      x: getFiniteNumber(item.x, 0),
      y: getFiniteNumber(item.y, 0),
      rgb,
      score: getFiniteNumber(item.score, 0),
    });
  }
  return result;
}

/**
 * 解析多点找色协议响应中的 `matches` 数组。
 * @param rawMatches 协议原始 matches 字段。
 * @returns 强类型多点命中列表。
 */
function parseMultiColorMatches(rawMatches: unknown): VisionMultiColorMatch[] {
  if (!Array.isArray(rawMatches)) return [];

  const result: VisionMultiColorMatch[] = [];
  for (const item of rawMatches) {
    if (!checks.isRecord(item)) {
      continue;
    }
    result.push({
      x: getFiniteNumber(item.x, 0),
      y: getFiniteNumber(item.y, 0),
      matchedOffsets: getFiniteNumber(item.matched_offsets, 0),
      totalOffsets: getFiniteNumber(item.total_offsets, 0),
      score: getFiniteNumber(item.score, 0),
    });
  }
  return result;
}

/**
 * 解析模板匹配协议响应中的 `matches` 数组。
 * @param rawMatches 协议原始 matches 字段。
 * @returns 强类型模板匹配命中列表。
 */
function parseTemplateMatches(rawMatches: unknown): VisionTemplateMatch[] {
  if (!Array.isArray(rawMatches)) return [];

  const result: VisionTemplateMatch[] = [];
  for (const item of rawMatches) {
    if (!checks.isRecord(item)) {
      continue;
    }
    result.push({
      x: getFiniteNumber(item.x, 0),
      y: getFiniteNumber(item.y, 0),
      width: getFiniteNumber(item.width, 0),
      height: getFiniteNumber(item.height, 0),
      matchedScale: getFiniteNumber(item.matched_scale, 1),
      score: getFiniteNumber(item.score, 0),
    });
  }
  return result;
}

/**
 * 本机回环视觉 Sidecar（vision-rs v0.2.0）客户端。
 * 构造时即锁定经白名单校验的回环 `baseUrl`，全部调用走回环直连与短超时，离线时优雅降级不抛未捕获异常。
 */
export class VisionSidecarClient {
  private readonly baseUrl: string;             /** 已过严格回环白名单校验的视觉服务基址 */
  private readonly healthTimeoutMs: number;     /** 健康探测默认超时毫秒数 */
  private readonly requestTimeoutMs: number;    /** 帧上传与匹配请求默认超时毫秒数 */

  /**
   * 构造严格回环限定的视觉 Sidecar 客户端实例。
   * @param options 可选回环基址与超时配置（单对象入参 `#783`）。
   */
  constructor(options?: VisionSidecarClientOptions) {
    let rawUrl = DEFAULT_VISION_BASE_URL;
    if (options?.baseUrl !== undefined) {
      rawUrl = options.baseUrl;
    }
    this.baseUrl = validateVisionBaseUrl(rawUrl);
    this.healthTimeoutMs = normalizeTimeoutMs(options?.healthTimeoutMs, DEFAULT_VISION_HEALTH_TIMEOUT_MS);
    this.requestTimeoutMs = normalizeTimeoutMs(options?.requestTimeoutMs, DEFAULT_VISION_REQUEST_TIMEOUT_MS);
  }

  /**
   * 获取当前客户端锁定的规范化回环基址。
   * @returns 回环基址字符串（如 `http://127.0.0.1:30198`）。
   */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * 探测本机视觉 Sidecar 健康状态（`GET /health`），核验 `ok: true` 与 `engine === 'vision-rs'`。
   * @param input 可选超时与中止信号入参（单对象入参 `#783`）。
   * @returns 结构化健康探测结果（离线返回 `{ available: false, reason: 'offline', ... }`）。
   */
  async getHealth(input?: VisionHealthInput): Promise<VisionHealthResult> {
    const timeoutMs = normalizeTimeoutMs(input?.timeoutMs, this.healthTimeoutMs);
    const res = await this.sendJsonRequest({
      method: 'GET',
      endpointPath: '/health',
      timeoutMs,
      signal: input?.signal,
    });
    if (!res.ok) {
      return {
        available: false,
        baseUrl: this.baseUrl,
        version: '',
        engine: '',
        cachedFrames: 0,
        latencyMs: res.latencyMs,
        reason: res.reason,
      };
    }

    if (res.status !== 200 || res.data.ok !== true) {
      return {
        available: false,
        baseUrl: this.baseUrl,
        version: '',
        engine: '',
        cachedFrames: 0,
        latencyMs: res.latencyMs,
        reason: `http_${String(res.status)}`,
      };
    }

    let engine = '';
    if (typeof res.data.engine === 'string') {
      engine = res.data.engine.trim();
    }
    if (engine !== 'vision-rs') {
      return {
        available: false,
        baseUrl: this.baseUrl,
        version: '',
        engine,
        cachedFrames: 0,
        latencyMs: res.latencyMs,
        reason: 'invalid_engine',
      };
    }

    let version = '';
    if (typeof res.data.version === 'string') {
      version = res.data.version.trim();
    }
    const cachedFrames = Math.max(0, Math.floor(getFiniteNumber(res.data.cachedFrames, 0)));
    return {
      available: true,
      baseUrl: this.baseUrl,
      version,
      engine,
      cachedFrames,
      latencyMs: res.latencyMs,
    };
  }

  /**
   * 上传一帧图像至视觉 Sidecar LRU 内存缓存（`POST /v1/frames`），返回可复用的 `frameId`。
   * @param input 帧上传单对象入参（遵循 `#783` 规范）。
   * @returns 上传结果或离线/业务错误结构。
   */
  async registerFrame(input: VisionRegisterFrameInput): Promise<VisionRegisterFrameResult> {
    const payload: Record<string, unknown> = {};
    assignFrameSourceToPayload(payload, input, false);

    const res = await this.sendJsonRequest({
      method: 'POST',
      endpointPath: '/v1/frames',
      body: payload,
      timeoutMs: normalizeTimeoutMs(input.timeoutMs, this.requestTimeoutMs),
      signal: input.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        available: res.available,
        ...(res.statusCode !== undefined && { statusCode: res.statusCode }),
        reason: res.reason,
        error: res.error,
        latencyMs: res.latencyMs,
      };
    }
    if (res.status !== 200 || res.data.ok !== true) {
      return buildSidecarBusinessFailure(res.status, res.data, res.latencyMs);
    }

    let frameId = '';
    if (typeof res.data.frame_id === 'string') {
      frameId = res.data.frame_id;
    }
    return {
      ok: true,
      available: true,
      frameId,
      width: getFiniteNumber(res.data.width, 0),
      height: getFiniteNumber(res.data.height, 0),
      createdMs: getFiniteNumber(res.data.created_ms, 0),
      cachedFrames: Math.max(0, Math.floor(getFiniteNumber(res.data.cachedFrames, 0))),
      elapsedMs: getFiniteNumber(res.data.elapsed_ms, 0),
      latencyMs: res.latencyMs,
    };
  }

  /**
   * 定位单色像素（`POST /v1/find-color`）。
   * @param input 单色查找单对象入参（遵循 `#783` 规范）。
   * @returns 命中列表与耗时元数据，或离线/业务错误结构。
   */
  async findColor(input: VisionFindColorInput): Promise<VisionFindColorResult> {
    const trimmedColor = input.color.trim();
    if (trimmedColor.length === 0) {
      throw new Error('参数 color 不能为空');
    }

    const payload: Record<string, unknown> = { color: trimmedColor };
    assignFrameSourceToPayload(payload, input, true);
    assignOptionalRoi(payload, input.roi);
    if (input.sim !== undefined) {
      payload.sim = input.sim;
    }
    if (input.dir !== undefined) {
      payload.dir = input.dir;
    }
    if (input.stepX !== undefined) {
      payload.step_x = input.stepX;
    }
    if (input.stepY !== undefined) {
      payload.step_y = input.stepY;
    }
    if (input.mode !== undefined) {
      payload.mode = input.mode;
    }
    if (input.maxResults !== undefined) {
      payload.max_results = input.maxResults;
    }

    const res = await this.sendJsonRequest({
      method: 'POST',
      endpointPath: '/v1/find-color',
      body: payload,
      timeoutMs: normalizeTimeoutMs(input.timeoutMs, this.requestTimeoutMs),
      signal: input.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        available: res.available,
        ...(res.statusCode !== undefined && { statusCode: res.statusCode }),
        reason: res.reason,
        error: res.error,
        latencyMs: res.latencyMs,
      };
    }
    if (res.status !== 200 || res.data.ok !== true) {
      return buildSidecarBusinessFailure(res.status, res.data, res.latencyMs);
    }

    const matches = parseColorMatches(res.data.matches);
    return {
      ok: true,
      available: true,
      command: 'find-color',
      matches,
      count: getFiniteNumber(res.data.count, matches.length),
      cacheHit: res.data.cache_hit === true,
      elapsedMs: getFiniteNumber(res.data.elapsed_ms, 0),
      latencyMs: res.latencyMs,
    };
  }

  /**
   * 用主点颜色和相对偏移点辨认多色图案（`POST /v1/find-multi-color`）。
   * @param input 多点找色单对象入参（遵循 `#783` 规范）。
   * @returns 命中列表与耗时元数据，或离线/业务错误结构。
   */
  async findMultiColor(input: VisionFindMultiColorInput): Promise<VisionFindMultiColorResult> {
    const trimmedFirst = input.first.trim();
    if (trimmedFirst.length === 0) {
      throw new Error('参数 first 不能为空');
    }
    if (typeof input.offsets === 'string' && input.offsets.trim().length === 0) {
      throw new Error('参数 offsets 不能为空字符串');
    }
    if (Array.isArray(input.offsets) && input.offsets.length === 0) {
      throw new Error('参数 offsets 数组不能为空');
    }

    let normalizedOffsets: string | readonly VisionMultiColorOffset[] = input.offsets;
    if (typeof input.offsets === 'string') {
      normalizedOffsets = input.offsets.trim();
    }
    if (typeof input.offsets !== 'string') {
      normalizedOffsets = input.offsets.map((offsetItem) => {
        let cleanTolerance = '';
        if (typeof offsetItem.tolerance === 'string') {
          cleanTolerance = offsetItem.tolerance.trim();
        }
        return {
          dx: offsetItem.dx,
          dy: offsetItem.dy,
          color: offsetItem.color.trim(),
          ...(cleanTolerance.length > 0 && { tolerance: cleanTolerance }),
        };
      });
    }

    const payload: Record<string, unknown> = {
      first: trimmedFirst,
      offsets: normalizedOffsets,
    };
    assignFrameSourceToPayload(payload, input, true);
    assignOptionalRoi(payload, input.roi);
    if (input.sim !== undefined) {
      payload.sim = input.sim;
    }
    if (input.dir !== undefined) {
      payload.dir = input.dir;
    }
    if (input.stepX !== undefined) {
      payload.step_x = input.stepX;
    }
    if (input.stepY !== undefined) {
      payload.step_y = input.stepY;
    }
    if (input.mode !== undefined) {
      payload.mode = input.mode;
    }
    if (input.maxResults !== undefined) {
      payload.max_results = input.maxResults;
    }

    const res = await this.sendJsonRequest({
      method: 'POST',
      endpointPath: '/v1/find-multi-color',
      body: payload,
      timeoutMs: normalizeTimeoutMs(input.timeoutMs, this.requestTimeoutMs),
      signal: input.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        available: res.available,
        ...(res.statusCode !== undefined && { statusCode: res.statusCode }),
        reason: res.reason,
        error: res.error,
        latencyMs: res.latencyMs,
      };
    }
    if (res.status !== 200 || res.data.ok !== true) {
      return buildSidecarBusinessFailure(res.status, res.data, res.latencyMs);
    }

    const matches = parseMultiColorMatches(res.data.matches);
    return {
      ok: true,
      available: true,
      command: 'find-multi-color',
      matches,
      count: getFiniteNumber(res.data.count, matches.length),
      cacheHit: res.data.cache_hit === true,
      elapsedMs: getFiniteNumber(res.data.elapsed_ms, 0),
      latencyMs: res.latencyMs,
    };
  }

  /**
   * 统计目标颜色在整图或 ROI 区域内的像素占比（`POST /v1/color-ratio`）。
   * @param input 颜色占比单对象入参（遵循 `#783` 规范）。
   * @returns 命中像素数、总采样像素数与占比（0~1），或离线/业务错误结构。
   */
  async colorRatio(input: VisionColorRatioInput): Promise<VisionColorRatioResult> {
    const trimmedColor = input.color.trim();
    if (trimmedColor.length === 0) {
      throw new Error('参数 color 不能为空');
    }

    const payload: Record<string, unknown> = { color: trimmedColor };
    assignFrameSourceToPayload(payload, input, true);
    assignOptionalRoi(payload, input.roi);
    if (input.sim !== undefined) {
      payload.sim = input.sim;
    }
    if (input.stepX !== undefined) {
      payload.step_x = input.stepX;
    }
    if (input.stepY !== undefined) {
      payload.step_y = input.stepY;
    }

    const res = await this.sendJsonRequest({
      method: 'POST',
      endpointPath: '/v1/color-ratio',
      body: payload,
      timeoutMs: normalizeTimeoutMs(input.timeoutMs, this.requestTimeoutMs),
      signal: input.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        available: res.available,
        ...(res.statusCode !== undefined && { statusCode: res.statusCode }),
        reason: res.reason,
        error: res.error,
        latencyMs: res.latencyMs,
      };
    }
    if (res.status !== 200 || res.data.ok !== true) {
      return buildSidecarBusinessFailure(res.status, res.data, res.latencyMs);
    }

    return {
      ok: true,
      available: true,
      command: 'color-ratio',
      matchedPixels: getFiniteNumber(res.data.matched_pixels, 0),
      totalPixels: getFiniteNumber(res.data.total_pixels, 0),
      ratio: getFiniteNumber(res.data.ratio, 0),
      cacheHit: res.data.cache_hit === true,
      elapsedMs: getFiniteNumber(res.data.elapsed_ms, 0),
      latencyMs: res.latencyMs,
    };
  }

  /**
   * 模板图像匹配（`POST /v1/find-template`，协议响应 command 恒为 `find-image`）。
   * @param input 模板匹配单对象入参（遵循 `#783` 规范）。
   * @returns 匹配框列表与耗时元数据，或离线/业务错误结构。
   */
  async findTemplate(input: VisionFindTemplateInput): Promise<VisionFindTemplateResult> {
    const payload: Record<string, unknown> = {};
    assignFrameSourceToPayload(payload, input, true);
    assignTemplateSourceToPayload(payload, input);
    assignOptionalRoi(payload, input.roi);
    if (input.threshold !== undefined) {
      payload.threshold = input.threshold;
    }
    if (input.nmsIou !== undefined) {
      payload.nms_iou = input.nmsIou;
    }
    if (input.maxResults !== undefined) {
      payload.max_results = input.maxResults;
    }
    if (input.scales !== undefined) {
      payload.scales = [...input.scales];
    }
    if (input.metric !== undefined) {
      payload.metric = input.metric;
    }
    if (input.transparent !== undefined) {
      payload.transparent = input.transparent;
    }
    if (input.transparentColor !== undefined) {
      payload.transparent_color = input.transparentColor;
    }
    if (input.minAlpha !== undefined) {
      payload.min_alpha = input.minAlpha;
    }
    if (input.usePyramid !== undefined) {
      payload.use_pyramid = input.usePyramid;
    }
    if (input.sadPrescreen !== undefined) {
      payload.sad_prescreen = input.sadPrescreen;
    }

    const res = await this.sendJsonRequest({
      method: 'POST',
      endpointPath: '/v1/find-template',
      body: payload,
      timeoutMs: normalizeTimeoutMs(input.timeoutMs, this.requestTimeoutMs),
      signal: input.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        available: res.available,
        ...(res.statusCode !== undefined && { statusCode: res.statusCode }),
        reason: res.reason,
        error: res.error,
        latencyMs: res.latencyMs,
      };
    }
    if (res.status !== 200 || res.data.ok !== true) {
      return buildSidecarBusinessFailure(res.status, res.data, res.latencyMs);
    }

    const matches = parseTemplateMatches(res.data.matches);
    return {
      ok: true,
      available: true,
      command: 'find-image',
      matches,
      count: getFiniteNumber(res.data.count, matches.length),
      cacheHit: res.data.cache_hit === true,
      elapsedMs: getFiniteNumber(res.data.elapsed_ms, 0),
      latencyMs: res.latencyMs,
    };
  }

  /**
   * 通过回环直连发送单次 JSON HTTP 请求，带超时熔断、禁 3xx 跳转与离线优雅降级。
   * @param input 请求方法、协议路径、可选 JSON 载荷、超时与中止信号。
   * @returns 归一化 JSON 响应或结构化离线/超时结果。
   */
  private async sendJsonRequest(input: SidecarJsonRequestInput): Promise<SidecarRawResponse> {
    const startMs = Date.now();
    const targetUrl = `${this.baseUrl}${input.endpointPath}`;

    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, input.timeoutMs);

    const onParentAbort = (): void => {
      timeoutController.abort();
    };
    input.signal?.addEventListener('abort', onParentAbort, { once: true });
    if (input.signal?.aborted === true) {
      timeoutController.abort();
    }

    const headers: Record<string, string> = {};
    let bodyText: string | undefined;
    if (input.method === 'POST' && input.body !== undefined) {
      headers['content-type'] = 'application/json';
      bodyText = JSON.stringify(input.body);
    }

    try {
      const response = await netProxy.fetchLoopbackDirect(targetUrl, {
        method: input.method,
        headers,
        body: bodyText,
        signal: timeoutController.signal,
        redirect: 'manual',
      });
      security.assertNoOutboundRedirect(response);
      const rawBytes = await readBoundedResponseBytes(response, MAX_VISION_RESPONSE_BYTES);
      const latencyMs = Math.max(0, Date.now() - startMs);
      const textBody = rawBytes.toString('utf8').trim();
      if (textBody.length === 0) {
        return {
          ok: false,
          available: true,
          statusCode: response.status,
          reason: 'empty_response',
          error: `视觉 Sidecar 返回空响应（HTTP ${String(response.status)}）`,
          latencyMs,
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(textBody);
      } catch {
        return {
          ok: false,
          available: true,
          statusCode: response.status,
          reason: 'invalid_json',
          error: `视觉 Sidecar 返回非 JSON 响应（HTTP ${String(response.status)}）`,
          latencyMs,
        };
      }
      if (!checks.isRecord(parsed)) {
        return {
          ok: false,
          available: true,
          statusCode: response.status,
          reason: 'invalid_json',
          error: '视觉 Sidecar 响应 JSON 根节点必须为对象',
          latencyMs,
        };
      }
      return {
        ok: true,
        status: response.status,
        data: parsed,
        latencyMs,
      };
    } catch (err: unknown) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      if (err instanceof security.SecurityError) {
        return {
          ok: false,
          available: false,
          reason: 'security_blocked',
          error: err.message,
          latencyMs,
        };
      }
      if (timedOut) {
        return {
          ok: false,
          available: false,
          reason: 'timeout',
          error: `本机视觉 Sidecar 请求超时（>${String(input.timeoutMs)}ms）`,
          latencyMs,
        };
      }
      if (input.signal?.aborted === true) {
        return {
          ok: false,
          available: false,
          reason: 'aborted',
          error: '本机视觉 Sidecar 请求已中止',
          latencyMs,
        };
      }
      return {
        ok: false,
        available: false,
        reason: 'offline',
        error: '本机视觉 Sidecar 未启动或不可达（offline）',
        latencyMs,
      };
    } finally {
      clearTimeout(timeoutHandle);
      input.signal?.removeEventListener('abort', onParentAbort);
    }
  }
}
