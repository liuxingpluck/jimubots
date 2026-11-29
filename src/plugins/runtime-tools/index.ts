/**
 * 运行时工具统一底座插件（合并 workspaces 安全工作区 + file-tools 文件工具 + exec 白名单命令执行
 * + media-gen 生图配音 + vision 本机回环视觉 Sidecar 工具与状态探测）：
 * 同时提供 `ctx.workspaces`、`ctx.fileTools`、`ctx.exec`、`ctx.mediaGen` 与 `ctx.vision` 五个 Cordis 服务，
 * 支持与旧版细粒度插件名 `'workspaces'` / `'file-tools'` / `'exec'` 混配且保持 100% 幂等与零回归。
 */
import * as fs from 'node:fs';
import * as cordis from 'cordis';
import type { JimuHttpServer } from '../../Server.ts';
import type { Session } from '../../Sessions.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type { PluginContract } from '../Contract.ts';
import * as execMod from './Exec.ts';
import * as fileToolsMod from './FileTools.ts';
import * as mediaGenMod from './MediaGen.ts';
import * as visionMod from './VisionClient.ts';
import * as workspacesMod from './Workspaces.ts';

export * from './Workspaces.ts';
export * from './FileTools.ts';
export * from './Exec.ts';
export * from './MediaGen.ts';
export * from './VisionClient.ts';

declare module 'cordis' {
  interface Context {
    vision: VisionSidecarService;    /** 本机回环视觉 Sidecar 工具与状态探测服务 */
  }
}

/** 插件唯一标识名称。 */
export const name = 'runtime-tools';

/** 插件语义化版本号。 */
export const version = '0.8.39';

/** Cordis 强依赖注入声明（需等待 resources 与 tools 骨架服务就绪）。 */
export const inject = ['resources', 'tools'] as const;

/** Cordis 可选协同依赖注入声明（按需优先等待 approval 审批闸门就绪）。 */
export const optionalInject = ['approval'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L2',
    summary: '运行时安全工具统一插件（workspaces + fileTools + exec + mediaGen + vision）',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['approval', 'bots'],
    coreServices: ['resources', 'tools'],
  },
  reads: {
    configKeys: [
      'config.workspaces',
      'config.programs',
      'config.providers',
      'plugins[runtime-tools].workspaces',
      'plugins[runtime-tools].fileTools',
      'plugins[runtime-tools].exec',
      'plugins[runtime-tools].mediaGen',
      'plugins[runtime-tools].vision',
    ],
    envVars: ['JIMUBOTS_VISION_URL'],
    tables: [],
    events: ['http/register', 'config/reloaded', 'ready'],
  },
  writes: {
    tables: [],
    sessionMetaKeys: ['workspace'],
    spawnsSessions: [],
    events: [],
    services: ['workspaces', 'fileTools', 'exec', 'mediaGen', 'vision'],
  },
  exits: {
    routes: ['GET /api/workspaces', 'POST /api/workspaces', 'GET /api/vision/status'],
    tools: [
      'list_workspaces',
      'create_workspace',
      'use_workspace',
      'read_file',
      'write_file',
      'list_dir',
      'search_files',
      'run_command',
      'image_generate',
      'tts_generate',
      'vision_health',
      'vision_register_frame',
      'vision_find_color',
      'vision_find_multi_color',
      'vision_color_ratio',
      'vision_find_template',
    ],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.tools.register 经 Tools.ts ctx.effect 自动注销全部 16 个工具；HTTP 路由与 sidecar 状态探活需重启生效。',
} as const satisfies PluginContract;

/** 视觉工具从工作区读取单张本地图片的体积硬上限（10 MiB 原始字节，Base64 约 13.3 MiB）。 */
const MAX_VISION_WORKSPACE_IMAGE_BYTES = 10 * 1024 * 1024;

/** 视觉单请求中单张及合计 Base64 图像载荷硬上限（15 MiB，确保完整 JSON 报文严守 Sidecar 16 MiB 上限）。 */
const MAX_VISION_BASE64_PAYLOAD_CHARS = 15 * 1024 * 1024;

/** 允许的视觉单色/多色匹配模式集合。 */
const ALLOWED_VISION_MODES = new Set<string>(['first', 'best', 'all']);

/** 允许的模板匹配度量算法集合。 */
const ALLOWED_TEMPLATE_METRICS = new Set<string>(['rgb_ncc', 'gray_ncc', 'rgb_sad', 'gray_sad']);

/** 允许的模板透明掩码模式集合。 */
const ALLOWED_TRANSPARENT_MODES = new Set<string>(['none', 'auto_corners', 'key_color', 'alpha']);

/** 视觉服务挂载入参（遵循 `#783` 规范）。 */
export interface MountVisionInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选视觉插件分段配置 */
}

/** 解析后的视觉服务运行期配置。 */
interface VisionRuntimeConfig {
  readonly explicitBaseUrl?: string;     /** 可选显式配置的回环基址 */
  readonly healthTimeoutMs: number;      /** 健康探测超时毫秒数 */
  readonly requestTimeoutMs: number;     /** 图像匹配超时毫秒数 */
}

/** 校验工作区图片路径的单对象入参（遵循 `#783` 规范）。 */
interface ReadSafeWorkspaceImageInput {
  readonly ctx: cordis.Context;      /** Cordis 插件上下文句柄 */
  readonly session: Session;         /** 发起工具调用的会话实例 */
  readonly candidatePath: string;    /** 工作区内相对图片路径 */
  readonly paramName: string;        /** 入参名（imagePath / templatePath） */
}

/**
 * 解析并归一化视觉服务运行期配置（兼容平铺与 `vision` 分段键名）。
 * @param rawConfig 可选插件配置对象。
 * @returns 归一化配置快照。
 */
function parseVisionRuntimeConfig(rawConfig: unknown): VisionRuntimeConfig {
  let explicitBaseUrl: string | undefined;
  let healthTimeoutMs = visionMod.DEFAULT_VISION_HEALTH_TIMEOUT_MS;
  let requestTimeoutMs = visionMod.DEFAULT_VISION_REQUEST_TIMEOUT_MS;

  if (checks.isRecord(rawConfig)) {
    const rawUrl = rawConfig.baseUrl ?? rawConfig.base_url ?? rawConfig.visionUrl ?? rawConfig.vision_url;
    if (typeof rawUrl === 'string' && rawUrl.trim().length > 0) {
      explicitBaseUrl = rawUrl.trim();
    }
    const rawHealthMs = rawConfig.healthTimeoutMs ?? rawConfig.health_timeout_ms;
    if (typeof rawHealthMs === 'number' && Number.isFinite(rawHealthMs) && rawHealthMs > 0) {
      healthTimeoutMs = Math.floor(rawHealthMs);
    }
    const rawReqMs = rawConfig.requestTimeoutMs ?? rawConfig.request_timeout_ms;
    if (typeof rawReqMs === 'number' && Number.isFinite(rawReqMs) && rawReqMs > 0) {
      requestTimeoutMs = Math.floor(rawReqMs);
    }
  }

  return {
    ...(explicitBaseUrl !== undefined && { explicitBaseUrl }),
    healthTimeoutMs,
    requestTimeoutMs,
  };
}

/**
 * 严格获取当前会话已绑定的授权工作区（SEC-03：未绑定工作区时直接拒绝，绝不回落 default）。
 * @param ctx Cordis 上下文句柄。
 * @param session 当前会话实例。
 * @returns 已登记的授权工作区摘要。
 */
function requireBoundSessionWorkspace(ctx: cordis.Context, session: Session): workspacesMod.WorkspaceInfo {
  let boundName = '';
  const metaWorkspace = session.getMeta('workspace');
  if (typeof metaWorkspace === 'string' && metaWorkspace.trim().length > 0) {
    boundName = metaWorkspace.trim();
  }

  if (boundName.length === 0) {
    const rowRecord: unknown = session.row;
    const hasRowWorkspace =
      checks.isRecord(rowRecord)
      && typeof rowRecord.workspace === 'string'
      && rowRecord.workspace.trim().length > 0;
    if (hasRowWorkspace) {
      boundName = (rowRecord.workspace as string).trim();
    }
  }

  if (boundName.length === 0) {
    throw new security.SecurityError('SEC-03', 403, '当前会话未绑定工作区，禁止通过视觉工具读取本地图片文件');
  }

  const workspaceInfo = ctx.workspaces.getWorkspace(boundName);
  if (workspaceInfo === undefined) {
    throw new security.SecurityError('SEC-03', 404, `当前会话绑定的工作区未登记：${boundName}`);
  }
  return workspaceInfo;
}

/**
 * 校验单张 Base64 图像数据长度不超过 15 MiB 视觉载荷预算。
 * @param base64Text 待检 Base64 字符串。
 * @param paramName 参数名称（imageData / templateData / imagePath）。
 */
function assertSingleBase64ImageBudget(base64Text: string, paramName: string): void {
  if (base64Text.length > MAX_VISION_BASE64_PAYLOAD_CHARS) {
    throw new security.SecurityError(
      'SEC-03',
      413,
      `参数 ${paramName} 的 Base64 长度超过 15MB 视觉请求上限（${String(base64Text.length)} chars）`,
    );
  }
}

/**
 * 严格按 SEC-03 校验工作区内图片路径并经只读文件描述符有界读取为 Base64（防路径穿越、软链逃逸与 TOCTOU）。
 * @param input 上下文、会话、候选相对路径与参数名。
 * @returns 已核验图片文件的 Base64 文本。
 */
function readSafeWorkspaceImageAsBase64(input: ReadSafeWorkspaceImageInput): string {
  const workspaceInfo = requireBoundSessionWorkspace(input.ctx, input.session);
  const safeAbsPath = security.resolveSafeWorkspacePath(workspaceInfo.root, input.candidatePath);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(safeAbsPath, openFlags);
  } catch (err: unknown) {
    const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ELOOP') {
      throw new security.SecurityError('SEC-03', 403, `参数 ${input.paramName} 禁止通过符号链接读取工作区图片`);
    }
    throw err;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new security.SecurityError('SEC-03', 400, `参数 ${input.paramName} 必须指向工作区内的普通图片文件`);
    }
    if (stat.size === 0) {
      throw new Error(`参数 ${input.paramName} 指向的图片文件为空`);
    }
    if (stat.size > MAX_VISION_WORKSPACE_IMAGE_BYTES) {
      throw new security.SecurityError(
        'SEC-03',
        413,
        `图片文件体积超过 10MB 视觉传输上限：${input.candidatePath}（${String(stat.size)} bytes）`,
      );
    }

    const chunkSize = 64 * 1024;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const readBuf = Buffer.allocUnsafe(chunkSize);
      const bytesRead = fs.readSync(fd, readBuf, 0, chunkSize, null);
      if (bytesRead <= 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > MAX_VISION_WORKSPACE_IMAGE_BYTES) {
        throw new security.SecurityError(
          'SEC-03',
          413,
          `图片文件体积超过 10MB 视觉传输上限：${input.candidatePath}（>${String(MAX_VISION_WORKSPACE_IMAGE_BYTES)} bytes）`,
        );
      }
      chunks.push(readBuf.subarray(0, bytesRead));
    }
    if (totalBytes === 0) {
      throw new Error(`参数 ${input.paramName} 指向的图片文件为空`);
    }
    const base64Data = Buffer.concat(chunks, totalBytes).toString('base64');
    assertSingleBase64ImageBudget(base64Data, input.paramName);
    return base64Data;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 校验并提取可选 ROI 参数对象。
 * @param rawRoi 工具入参中的 `roi` 原始值。
 * @returns 强类型 ROI 对象或 undefined。
 */
function parseOptionalRoiArg(rawRoi: unknown): visionMod.VisionRoi | undefined {
  if (rawRoi === undefined) return undefined;

  if (!checks.isRecord(rawRoi)) {
    throw new Error('参数 roi 必须为对象（{ x, y, width, height }）');
  }

  const { x, y, width, height } = rawRoi;
  const isValidCoords =
    typeof x === 'number'
    && Number.isInteger(x)
    && x >= 0
    && typeof y === 'number'
    && Number.isInteger(y)
    && y >= 0
    && typeof width === 'number'
    && Number.isInteger(width)
    && width > 0
    && typeof height === 'number'
    && Number.isInteger(height)
    && height > 0;
  if (!isValidCoords) {
    throw new Error('参数 roi 的 x/y 必须为非负整数，width/height 必须为正整数');
  }

  return { x, y, width, height };
}

/**
 * 校验并提取可选有限数值参数。
 * @param rawValue 原始参数值。
 * @param name 参数名称。
 * @returns 数值或 undefined。
 */
function parseOptionalNumberArg(rawValue: unknown, name: string): number | undefined {
  if (rawValue === undefined) return undefined;

  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    throw new Error(`参数 ${name} 必须为有限数值`);
  }
  return rawValue;
}

/**
 * 校验并提取可选布尔参数。
 * @param rawValue 原始参数值。
 * @param name 参数名称。
 * @returns 布尔值或 undefined。
 */
function parseOptionalBooleanArg(rawValue: unknown, name: string): boolean | undefined {
  if (rawValue === undefined) return undefined;

  if (typeof rawValue !== 'boolean') {
    throw new Error(`参数 ${name} 必须为布尔值`);
  }
  return rawValue;
}

/**
 * 校验并提取可选枚举字符串参数。
 * @param rawValue 原始参数值。
 * @param name 参数名称。
 * @param allowed 允许的取值集合。
 * @returns 校验通过的字符串或 undefined。
 */
function parseOptionalEnumArg<T extends string>(
  rawValue: unknown,
  name: string,
  allowed: ReadonlySet<string>,
): T | undefined {
  if (rawValue === undefined) return undefined;

  if (typeof rawValue !== 'string' || !allowed.has(rawValue)) {
    throw new Error(`参数 ${name} 取值非法：${JSON.stringify(rawValue)}`);
  }
  return rawValue as T;
}

/**
 * 从工具入参中解析源图输入（`frameId` / `imagePath` / `imageData` 三选一互斥，其中 `imagePath` 强制过 SEC-03）。
 * @param ctx Cordis 上下文句柄。
 * @param session 当前会话实例。
 * @param args 工具入参对象。
 * @returns 可直接传入 `VisionSidecarClient` 的源图输入对象。
 */
function resolveToolFrameSource(
  ctx: cordis.Context,
  session: Session,
  args: Record<string, unknown>,
): visionMod.VisionFrameSourceInput {
  let frameId: string | undefined;
  let imagePath: string | undefined;
  let imageData: string | undefined;
  let sourceCount = 0;

  if (args.frameId !== undefined) {
    if (typeof args.frameId !== 'string' || args.frameId.trim().length === 0) {
      throw new Error('参数 frameId 必须为非空字符串');
    }
    frameId = args.frameId.trim();
    sourceCount += 1;
  }
  if (args.imagePath !== undefined) {
    if (typeof args.imagePath !== 'string' || args.imagePath.trim().length === 0) {
      throw new Error('参数 imagePath 必须为非空字符串');
    }
    imagePath = args.imagePath.trim();
    sourceCount += 1;
  }
  if (args.imageData !== undefined) {
    if (typeof args.imageData !== 'string' || args.imageData.trim().length === 0) {
      throw new Error('参数 imageData 必须为非空字符串');
    }
    imageData = args.imageData.trim();
    sourceCount += 1;
  }

  if (sourceCount === 0) {
    throw new Error('必须提供 frameId、imagePath 或 imageData 之一作为待识别图像来源');
  }
  if (sourceCount > 1) {
    throw new Error('参数 frameId、imagePath 与 imageData 互斥，只能提供其中一种');
  }

  if (frameId !== undefined) return { frameId };

  if (imageData !== undefined) {
    assertSingleBase64ImageBudget(imageData, 'imageData');
    return { data: imageData };
  }

  const base64Data = readSafeWorkspaceImageAsBase64({
    ctx,
    session,
    candidatePath: imagePath as string,
    paramName: 'imagePath',
  });
  return { data: base64Data };
}

/**
 * 解析并校验多点找色 `offsets` 入参（支持紧凑字符串或结构化偏移点数组）。
 * @param rawOffsets 工具入参中的 `offsets` 原始值。
 * @returns 校验通过的偏移点字符串或对象数组。
 */
function parseMultiColorOffsetsArg(rawOffsets: unknown): string | readonly visionMod.VisionMultiColorOffset[] {
  if (typeof rawOffsets === 'string') {
    const trimmed = rawOffsets.trim();
    if (trimmed.length === 0) {
      throw new Error('参数 offsets 字符串不能为空');
    }
    return trimmed;
  }

  if (!Array.isArray(rawOffsets) || rawOffsets.length === 0) {
    throw new Error('参数 offsets 必须为非空字符串或偏移点对象数组');
  }

  const parsedList: visionMod.VisionMultiColorOffset[] = [];
  for (const item of rawOffsets) {
    if (!checks.isRecord(item)) {
      throw new Error('参数 offsets 数组元素必须为对象（{ dx, dy, color, tolerance? }）');
    }
    const validItem =
      typeof item.dx === 'number'
      && Number.isInteger(item.dx)
      && typeof item.dy === 'number'
      && Number.isInteger(item.dy)
      && typeof item.color === 'string'
      && item.color.trim().length > 0;
    if (!validItem) {
      throw new Error('offsets 项必须包含整数 dx、dy 与非空字符串 color');
    }
    let tolerance: string | undefined;
    if (item.tolerance !== undefined) {
      if (typeof item.tolerance !== 'string') {
        throw new Error('offsets 项的 tolerance 必须为字符串');
      }
      tolerance = item.tolerance.trim();
    }
    parsedList.push({
      dx: item.dx as number,
      dy: item.dy as number,
      color: (item.color as string).trim(),
      ...(tolerance !== undefined && tolerance.length > 0 && { tolerance }),
    });
  }
  return parsedList;
}

/** 通用 ROI 属性 JSON Schema 定义。 */
const ROI_PARAM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  description: '可选矩形感兴趣区域（左闭右开，坐标相对源图左上角）',
  properties: {
    x: { type: 'integer', minimum: 0, description: '区域左上角 X 坐标' },
    y: { type: 'integer', minimum: 0, description: '区域左上角 Y 坐标' },
    width: { type: 'integer', minimum: 1, description: '区域宽度（像素）' },
    height: { type: 'integer', minimum: 1, description: '区域高度（像素）' },
  },
  required: ['x', 'y', 'width', 'height'],
  additionalProperties: false,
};

/**
 * 本机回环视觉 Sidecar 工具与状态探测服务（Cordis Service: vision）。
 * 注册 5 个只读原生 Agent 视觉工具及 `GET /api/vision/status` 状态路由。
 */
export class VisionSidecarService extends cordis.Service {
  private readonly runtimeConfig: VisionRuntimeConfig;    /** 视觉服务运行期超时与基址覆盖配置 */

  /**
   * 初始化本机回环视觉服务：注册 5 个原生视觉工具并监听 `http/register` 挂接状态路由。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选视觉分段配置。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'vision');
    this.runtimeConfig = parseVisionRuntimeConfig(rawConfig);
    this.registerVisionTools();
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerVisionRoutes(server);
    });
  }

  /**
   * 按当前配置、环境变量与托管程序表解析并构造严格回环限定的 `VisionSidecarClient`。
   * @returns 已过严格回环白名单校验的视觉客户端实例。
   */
  getClient(): visionMod.VisionSidecarClient {
    const baseUrl = visionMod.resolveVisionBaseUrl({
      explicitUrl: this.runtimeConfig.explicitBaseUrl,
      envUrl: process.env.JIMUBOTS_VISION_URL,
      programs: this.ctx.resources.config.programs,
    });
    return new visionMod.VisionSidecarClient({
      baseUrl,
      healthTimeoutMs: this.runtimeConfig.healthTimeoutMs,
      requestTimeoutMs: this.runtimeConfig.requestTimeoutMs,
    });
  }

  /**
   * 执行本机视觉 Sidecar 健康探测（离线返回 `offline`，非法基址配置收敛为 `invalid_url` 而绝不抛未捕获错误）。
   * @param input 可选超时与中止信号单对象入参（遵循 `#783` 规范）。
   * @returns 结构化健康探测结果。
   */
  async getHealth(input?: visionMod.VisionHealthInput): Promise<visionMod.VisionHealthResult> {
    let client: visionMod.VisionSidecarClient;
    try {
      client = this.getClient();
    } catch (err: unknown) {
      if (err instanceof security.SecurityError) {
        return {
          available: false,
          baseUrl: '',
          version: '',
          engine: '',
          cachedFrames: 0,
          latencyMs: 0,
          reason: 'invalid_url',
          error: err.message,
        };
      }
      throw err;
    }
    return client.getHealth(input);
  }

  /**
   * 向 Fastify 5 注册只读视觉 Sidecar 状态路由 `GET /api/vision/status`（仅允许 boss_admin / member）。
   * @param server JimuHttpServer 实例。
   */
  private registerVisionRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    app.get('/api/vision/status', async (req) => {
      const auth = server.getRequestAuth(req);
      security.requireVerified(auth);
      if (auth.role !== 'boss_admin' && auth.role !== 'member') {
        throw new security.SecurityError('SEC-01', 403, '仅管理员或成员账号可访问本机视觉服务状态接口');
      }

      const health = await this.getHealth();
      return {
        ok: true,
        available: health.available,
        baseUrl: health.baseUrl,
        version: health.version,
        cachedFrames: health.cachedFrames,
        latencyMs: health.latencyMs,
        ...(health.reason !== undefined && { reason: health.reason }),
        ...(health.error !== undefined && { error: health.error }),
      };
    });
  }

  /**
   * 向 `ctx.tools` 注册 6 个轻量只读视觉原生工具（均强制经工作区沙箱与回环客户端校验）。
   */
  private registerVisionTools(): void {
    this.ctx.tools.register({
      name: 'vision_health',
      description: '探测本机回环视觉 Sidecar（vision-rs）在线状态、版本号与当前 LRU 缓存帧数（离线自动降级）',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 vision_health 工具调用。 */
      run: async (_args, _session, signal) => {
        const health = await this.getHealth({ signal });
        return JSON.stringify({
          ok: true,
          available: health.available,
          baseUrl: health.baseUrl,
          version: health.version,
          engine: health.engine,
          cachedFrames: health.cachedFrames,
          latencyMs: health.latencyMs,
          ...(health.reason !== undefined && { reason: health.reason }),
          ...(health.error !== undefined && { error: health.error }),
        });
      },
    });

    this.ctx.tools.register({
      name: 'vision_register_frame',
      description: '将工作区安全图片或 Base64 图像上传至本机视觉 Sidecar 8 帧 LRU 缓存并返回 frameId，供后续找色/找图复用',
      parameters: {
        type: 'object',
        properties: {
          imagePath: {
            type: 'string',
            description: '仅限当前会话绑定工作区内的相对图片路径（与 imageData 互斥）',
          },
          imageData: {
            type: 'string',
            description: '可选 Base64 编码图片数据（与 imagePath 互斥）',
          },
        },
        additionalProperties: false,
      },
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 vision_register_frame 工具调用。 */
      run: async (args, session, signal) => {
        let imageData: string | undefined;
        let sourceCount = 0;
        if (args.imagePath !== undefined) {
          if (typeof args.imagePath !== 'string' || args.imagePath.trim().length === 0) {
            throw new Error('参数 imagePath 必须为非空字符串');
          }
          imageData = readSafeWorkspaceImageAsBase64({
            ctx: this.ctx,
            session,
            candidatePath: args.imagePath.trim(),
            paramName: 'imagePath',
          });
          sourceCount += 1;
        }
        if (args.imageData !== undefined) {
          if (typeof args.imageData !== 'string' || args.imageData.trim().length === 0) {
            throw new Error('参数 imageData 必须为非空字符串');
          }
          imageData = args.imageData.trim();
          assertSingleBase64ImageBudget(imageData, 'imageData');
          sourceCount += 1;
        }
        if (sourceCount === 0) {
          throw new Error('必须提供 imagePath 或 imageData 之一用于上传缓存帧');
        }
        if (sourceCount > 1) {
          throw new Error('参数 imagePath 与 imageData 互斥，只能提供其中一种');
        }

        const client = this.getClient();
        const result = await client.registerFrame({ data: imageData, signal });
        return JSON.stringify(result);
      },
    });

    this.ctx.tools.register({
      name: 'vision_find_color',
      description: '在本机视觉 Sidecar 缓存帧或当前工作区安全图片中定位单色像素（支持 ROI、相似度、步长与模式）',
      parameters: {
        type: 'object',
        properties: {
          frameId: { type: 'string', description: 'Sidecar 8 帧 LRU 缓存帧 ID（与 imagePath / imageData 互斥）' },
          imagePath: {
            type: 'string',
            description: '仅限当前会话绑定工作区内的相对图片路径（与 frameId / imageData 互斥）',
          },
          imageData: { type: 'string', description: '可选 Base64 编码图片数据（与 frameId / imagePath 互斥）' },
          color: { type: 'string', description: '必填颜色表达式，如 #FF2200、#FF2200-050505 或 #FF2200|#00FF00' },
          roi: ROI_PARAM_SCHEMA,
          sim: { type: 'number', minimum: 0, maximum: 1, description: '可选颜色相似度阈值（0~1）' },
          dir: { type: 'integer', minimum: 0, maximum: 8, description: '可选扫描方向（0~8，默认 0）' },
          stepX: { type: 'integer', minimum: 1, description: '可选水平采样步长（默认 1）' },
          stepY: { type: 'integer', minimum: 1, description: '可选垂直采样步长（默认 1）' },
          mode: { type: 'string', enum: ['first', 'best', 'all'], description: '可选返回模式（默认 first）' },
          maxResults: { type: 'integer', minimum: 1, description: '可选最大返回结果数量' },
        },
        required: ['color'],
        additionalProperties: false,
      },
      requiredParams: ['color'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 vision_find_color 工具调用。 */
      run: async (args, session, signal) => {
        if (typeof args.color !== 'string' || args.color.trim().length === 0) {
          throw new Error('参数 color 必须为非空字符串');
        }
        const source = resolveToolFrameSource(this.ctx, session, args);
        const client = this.getClient();
        const result = await client.findColor({
          ...source,
          color: args.color.trim(),
          roi: parseOptionalRoiArg(args.roi),
          sim: parseOptionalNumberArg(args.sim, 'sim'),
          dir: parseOptionalNumberArg(args.dir, 'dir'),
          stepX: parseOptionalNumberArg(args.stepX, 'stepX'),
          stepY: parseOptionalNumberArg(args.stepY, 'stepY'),
          mode: parseOptionalEnumArg<visionMod.VisionSearchMode>(args.mode, 'mode', ALLOWED_VISION_MODES),
          maxResults: parseOptionalNumberArg(args.maxResults, 'maxResults'),
          signal,
        });
        return JSON.stringify(result);
      },
    });

    this.ctx.tools.register({
      name: 'vision_find_multi_color',
      description: '在本机视觉 Sidecar 缓存帧或当前工作区安全图片中按主点颜色与相对偏移点辨认多色图案',
      parameters: {
        type: 'object',
        properties: {
          frameId: { type: 'string', description: 'Sidecar 8 帧 LRU 缓存帧 ID（与 imagePath / imageData 互斥）' },
          imagePath: {
            type: 'string',
            description: '仅限当前会话绑定工作区内的相对图片路径（与 frameId / imageData 互斥）',
          },
          imageData: { type: 'string', description: '可选 Base64 编码图片数据（与 frameId / imagePath 互斥）' },
          first: { type: 'string', description: '必填主点目标颜色表达式（如 #FF2200）' },
          offsets: {
            description: '必填相对偏移点数组（[{ dx, dy, color, tolerance? }]）或紧凑表达式（如 "5|0|#00FF00"）',
          },
          roi: ROI_PARAM_SCHEMA,
          sim: { type: 'number', minimum: 0, maximum: 1, description: '可选相似度阈值（默认 1.0）' },
          dir: { type: 'integer', minimum: 0, maximum: 8, description: '可选扫描方向（0~8，默认 0）' },
          stepX: { type: 'integer', minimum: 1, description: '可选水平采样步长（默认 1）' },
          stepY: { type: 'integer', minimum: 1, description: '可选垂直采样步长（默认 1）' },
          mode: { type: 'string', enum: ['first', 'best', 'all'], description: '可选返回模式（默认 first）' },
          maxResults: { type: 'integer', minimum: 1, description: '可选最大返回结果数量' },
        },
        required: ['first', 'offsets'],
        additionalProperties: false,
      },
      requiredParams: ['first', 'offsets'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 vision_find_multi_color 工具调用。 */
      run: async (args, session, signal) => {
        if (typeof args.first !== 'string' || args.first.trim().length === 0) {
          throw new Error('参数 first 必须为非空字符串');
        }
        const offsets = parseMultiColorOffsetsArg(args.offsets);
        const source = resolveToolFrameSource(this.ctx, session, args);
        const client = this.getClient();
        const result = await client.findMultiColor({
          ...source,
          first: args.first.trim(),
          offsets,
          roi: parseOptionalRoiArg(args.roi),
          sim: parseOptionalNumberArg(args.sim, 'sim'),
          dir: parseOptionalNumberArg(args.dir, 'dir'),
          stepX: parseOptionalNumberArg(args.stepX, 'stepX'),
          stepY: parseOptionalNumberArg(args.stepY, 'stepY'),
          mode: parseOptionalEnumArg<visionMod.VisionSearchMode>(args.mode, 'mode', ALLOWED_VISION_MODES),
          maxResults: parseOptionalNumberArg(args.maxResults, 'maxResults'),
          signal,
        });
        return JSON.stringify(result);
      },
    });

    this.ctx.tools.register({
      name: 'vision_color_ratio',
      description: '统计本机视觉 Sidecar 缓存帧或当前工作区安全图片指定区域内目标颜色的像素占比（0~1）',
      parameters: {
        type: 'object',
        properties: {
          frameId: { type: 'string', description: 'Sidecar 8 帧 LRU 缓存帧 ID（与 imagePath / imageData 互斥）' },
          imagePath: {
            type: 'string',
            description: '仅限当前会话绑定工作区内的相对图片路径（与 frameId / imageData 互斥）',
          },
          imageData: { type: 'string', description: '可选 Base64 编码图片数据（与 frameId / imagePath 互斥）' },
          color: { type: 'string', description: '必填目标颜色表达式（如 #FF2200）' },
          roi: ROI_PARAM_SCHEMA,
          sim: { type: 'number', minimum: 0, maximum: 1, description: '可选颜色相似度阈值（0~1）' },
          stepX: { type: 'integer', minimum: 1, description: '可选水平采样步长（默认 1）' },
          stepY: { type: 'integer', minimum: 1, description: '可选垂直采样步长（默认 1）' },
        },
        required: ['color'],
        additionalProperties: false,
      },
      requiredParams: ['color'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 vision_color_ratio 工具调用。 */
      run: async (args, session, signal) => {
        if (typeof args.color !== 'string' || args.color.trim().length === 0) {
          throw new Error('参数 color 必须为非空字符串');
        }
        const source = resolveToolFrameSource(this.ctx, session, args);
        const client = this.getClient();
        const result = await client.colorRatio({
          ...source,
          color: args.color.trim(),
          roi: parseOptionalRoiArg(args.roi),
          sim: parseOptionalNumberArg(args.sim, 'sim'),
          stepX: parseOptionalNumberArg(args.stepX, 'stepX'),
          stepY: parseOptionalNumberArg(args.stepY, 'stepY'),
          signal,
        });
        return JSON.stringify(result);
      },
    });

    this.ctx.tools.register({
      name: 'vision_find_template',
      description: '在本机视觉 Sidecar 缓存帧或当前工作区安全图片中执行模板图像匹配（支持多尺度、透明度与 NMS）',
      parameters: {
        type: 'object',
        properties: {
          frameId: { type: 'string', description: 'Sidecar 8 帧 LRU 缓存帧 ID（与 imagePath / imageData 互斥）' },
          imagePath: {
            type: 'string',
            description: '仅限当前会话绑定工作区内的相对图片路径（与 frameId / imageData 互斥）',
          },
          imageData: { type: 'string', description: '可选 Base64 编码源图数据（与 frameId / imagePath 互斥）' },
          templatePath: {
            type: 'string',
            description: '仅限当前会话绑定工作区内的相对图片路径（模板图，与 templateData 互斥）',
          },
          templateData: { type: 'string', description: '可选 Base64 编码模板图片数据（与 templatePath 互斥）' },
          roi: ROI_PARAM_SCHEMA,
          threshold: { type: 'number', minimum: 0, maximum: 1, description: '可选匹配阈值（默认 0.85）' },
          nmsIou: { type: 'number', minimum: 0, maximum: 1, description: '可选重叠框抑制 IoU 阈值（默认 0.3）' },
          maxResults: { type: 'integer', minimum: 1, description: '可选最大候选框数量（默认 100）' },
          scales: {
            type: 'array',
            items: { type: 'number' },
            description: '可选多尺度缩放系数数组（默认 [1.0]）',
          },
          metric: {
            type: 'string',
            enum: ['rgb_ncc', 'gray_ncc', 'rgb_sad', 'gray_sad'],
            description: '可选匹配相似度度量算法（默认 rgb_ncc）',
          },
          transparent: {
            type: 'string',
            enum: ['none', 'auto_corners', 'key_color', 'alpha'],
            description: '可选透明掩码处理策略',
          },
          transparentColor: { type: 'string', description: '可选 key_color 模式透明颜色值' },
          minAlpha: { type: 'integer', minimum: 0, maximum: 255, description: '可选 alpha 模式最小不透明度' },
          usePyramid: { type: 'boolean', description: '可选是否启用金字塔加速（默认 true）' },
          sadPrescreen: { type: 'boolean', description: '可选是否启用 SAD 粗筛（默认 true）' },
        },
        additionalProperties: false,
      },
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 vision_find_template 工具调用。 */
      run: async (args, session, signal) => {
        const source = resolveToolFrameSource(this.ctx, session, args);

        let templateData: string | undefined;
        let templateSourceCount = 0;
        if (args.templatePath !== undefined) {
          if (typeof args.templatePath !== 'string' || args.templatePath.trim().length === 0) {
            throw new Error('参数 templatePath 必须为非空字符串');
          }
          templateData = readSafeWorkspaceImageAsBase64({
            ctx: this.ctx,
            session,
            candidatePath: args.templatePath.trim(),
            paramName: 'templatePath',
          });
          templateSourceCount += 1;
        }
        if (args.templateData !== undefined) {
          if (typeof args.templateData !== 'string' || args.templateData.trim().length === 0) {
            throw new Error('参数 templateData 必须为非空字符串');
          }
          templateData = args.templateData.trim();
          assertSingleBase64ImageBudget(templateData, 'templateData');
          templateSourceCount += 1;
        }
        if (templateSourceCount === 0) {
          throw new Error('模板匹配必须提供 templatePath 或 templateData 之一');
        }
        if (templateSourceCount > 1) {
          throw new Error('参数 templatePath 与 templateData 互斥，只能提供其中一种');
        }

        //G 同请求源图与模板图 Base64 总长度硬上限 15 MiB，避免合计超过 Sidecar 16 MiB 请求体上限触发 413。
        const combinedBase64Chars = (source.data?.length ?? 0) + (templateData?.length ?? 0);
        if (combinedBase64Chars > MAX_VISION_BASE64_PAYLOAD_CHARS) {
          throw new security.SecurityError(
            'SEC-03',
            413,
            `源图与模板图 Base64 合计长度超过 15MB 视觉请求上限（${String(combinedBase64Chars)} chars），请先使用 vision_register_frame 缓存源图`,
          );
        }

        let scales: number[] | undefined;
        if (args.scales !== undefined) {
          if (!Array.isArray(args.scales) || args.scales.length === 0) {
            throw new Error('参数 scales 必须为非空正数数组');
          }
          scales = [];
          for (const entry of args.scales) {
            if (typeof entry !== 'number' || !Number.isFinite(entry) || entry <= 0) {
              throw new Error('参数 scales 数组元素必须为正数');
            }
            scales.push(entry);
          }
        }

        let transparentColor: string | undefined;
        if (args.transparentColor !== undefined) {
          if (typeof args.transparentColor !== 'string' || args.transparentColor.trim().length === 0) {
            throw new Error('参数 transparentColor 必须为非空字符串');
          }
          transparentColor = args.transparentColor.trim();
        }

        const client = this.getClient();
        const result = await client.findTemplate({
          ...source,
          templateData,
          roi: parseOptionalRoiArg(args.roi),
          threshold: parseOptionalNumberArg(args.threshold, 'threshold'),
          nmsIou: parseOptionalNumberArg(args.nmsIou, 'nmsIou'),
          maxResults: parseOptionalNumberArg(args.maxResults, 'maxResults'),
          scales,
          metric: parseOptionalEnumArg<visionMod.VisionTemplateMetric>(
            args.metric,
            'metric',
            ALLOWED_TEMPLATE_METRICS,
          ),
          transparent: parseOptionalEnumArg<visionMod.VisionTransparentMode>(
            args.transparent,
            'transparent',
            ALLOWED_TRANSPARENT_MODES,
          ),
          transparentColor,
          minAlpha: parseOptionalNumberArg(args.minAlpha, 'minAlpha'),
          usePyramid: parseOptionalBooleanArg(args.usePyramid, 'usePyramid'),
          sadPrescreen: parseOptionalBooleanArg(args.sadPrescreen, 'sadPrescreen'),
          signal,
        });
        return JSON.stringify(result);
      },
    });
  }
}

/**
 * 幂等挂载 vision 本机回环视觉 Sidecar 工具与状态探测服务（已挂载时直接返回，防止重复注册工具或路由）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountVisionSidecar(input: MountVisionInput): void {
  if (input.ctx.get('vision') !== undefined) return;

  new VisionSidecarService(input.ctx, input.rawConfig);
}

/**
 * 挂载 runtime-tools 运行时工具统一插件：依次幂等挂载 workspaces、fileTools、exec、mediaGen 与 vision 五个服务。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象（支持平铺配置或 `{ workspaces, fileTools, exec, mediaGen, vision }` 分段配置）。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  let workspacesConfig: unknown = rawConfig;
  let fileToolsConfig: unknown = rawConfig;
  let execConfig: unknown = rawConfig;
  let mediaGenConfig: unknown = rawConfig;
  let visionConfig: unknown = rawConfig;
  if (checks.isRecord(rawConfig)) {
    if (checks.isRecord(rawConfig.workspaces)) {
      workspacesConfig = rawConfig.workspaces;
    }
    if (checks.isRecord(rawConfig.fileTools)) {
      fileToolsConfig = rawConfig.fileTools;
    }
    if (checks.isRecord(rawConfig.exec)) {
      execConfig = rawConfig.exec;
    }
    if (checks.isRecord(rawConfig.mediaGen)) {
      mediaGenConfig = rawConfig.mediaGen;
    }
    if (checks.isRecord(rawConfig.vision)) {
      visionConfig = rawConfig.vision;
    }
  }

  workspacesMod.mountWorkspaces({ ctx, rawConfig: workspacesConfig });
  fileToolsMod.mountFileTools({ ctx, rawConfig: fileToolsConfig });
  execMod.mountExec({ ctx, rawConfig: execConfig });
  mediaGenMod.mountMediaGen({ ctx, rawConfig: mediaGenConfig });
  mountVisionSidecar({ ctx, rawConfig: visionConfig });
}
