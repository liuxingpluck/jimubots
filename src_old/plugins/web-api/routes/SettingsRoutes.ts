/**
 * 机器人名单、模型健康度、配置读取/热重载与受控只读媒体流路由模块：
 * - `GET /api/bots`
 * - `GET /api/models/health`
 * - `GET /api/settings`
 * - `POST /api/settings/reload`
 * - `GET /api/media/inbox`
 */
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type * as cordis from 'cordis';
import * as checks from '../../../utils/Checks.ts';
import * as configIO from '../../../utils/ConfigIO.ts';
import * as security from '../../../utils/Security.ts';
import type { RelayExclusiveHelperInfo } from '../../../types/Collab.ts';
import type { RemotePeerBotProfile } from '../../../types/PeerNode.ts';
import type {} from '../../peer-node/index.ts';
import * as replyAckMod from '../ReplyAck.ts';
import * as parsers from './Parsers.ts';
import type * as routeTypes from './Types.ts';

/** `GET /api/media/inbox` 允许读取的本地白名单媒体后缀与 MIME 映射表（SEC-03 + SEC-05，严禁 svg/html/脚本）。 */
const INBOX_MEDIA_EXT_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',           /** PNG 位图图片 */
  '.jpg': 'image/jpeg',          /** JPEG 图片 */
  '.jpeg': 'image/jpeg',         /** JPEG 图片 */
  '.webp': 'image/webp',         /** WebP 图片 */
  '.gif': 'image/gif',           /** GIF 动图 */
  '.bmp': 'image/bmp',           /** BMP 位图 */
  '.avif': 'image/avif',         /** AVIF 图片 */
  '.mp3': 'audio/mpeg',          /** MP3 音频 */
  '.wav': 'audio/wav',           /** WAV 音频 */
  '.ogg': 'audio/ogg',           /** OGG 音频 */
  '.opus': 'audio/opus',         /** Opus 音频 */
  '.m4a': 'audio/mp4',           /** M4A 音频 */
  '.aac': 'audio/aac',           /** AAC 音频 */
  '.flac': 'audio/flac',         /** FLAC 无损音频 */
  '.amr': 'audio/amr',           /** AMR 语音 */
  '.mp4': 'video/mp4',           /** MP4 视频 */
  '.m4v': 'video/mp4',           /** M4V 视频 */
  '.webm': 'video/webm',         /** WebM 音视频 */
  '.mov': 'video/quicktime',     /** QuickTime 视频 */
  '.mkv': 'video/x-matroska',    /** MKV 视频 */
  '.avi': 'video/x-msvideo',     /** AVI 视频 */
};

/** 匹配标准单段 HTTP Range 请求头（bytes=start-end）。 */
const SINGLE_BYTE_RANGE_RE = /^bytes=(\d+)-(\d*)$/iu;

/**
 * 校验工作区名称参数，拒绝任何目录穿越或分隔符（SEC-03）。
 * @param rawWorkspace 原始工作区查询参数。
 * @returns 校验通过的合法工作区名称。
 */
function parseSafeMediaWorkspaceParam(rawWorkspace: string): string {
  const cleanWorkspace = rawWorkspace.trim();
  if (
    cleanWorkspace.includes('..')
    || cleanWorkspace.includes('/')
    || cleanWorkspace.includes('\\')
    || !checks.SAFE_WORKSPACE_NAME.test(cleanWorkspace)
  ) {
    throw new security.SecurityError('SEC-03', 403, `非法的媒体工作区名称：${rawWorkspace}`);
  }
  return cleanWorkspace;
}

/**
 * 校验并解析本地白名单媒体文件的物理路径（SEC-03 防目录穿越与符号链接逃逸，仅放行 channels/、media-gen/ 与已授权工作区）。
 * @param input Cordis 上下文与查询参数 path / workspace。
 * @returns 经 realpath 核验的真实物理路径与对应白名单 MIME 类型。
 */
function resolveSafeInboxMediaFile(input: {
  readonly ctx: cordis.Context;      /** Cordis 插件上下文句柄 */
  readonly rawPath: unknown;         /** 查询参数 path 原文 */
  readonly rawWorkspace: unknown;    /** 可选查询参数 workspace 原文 */
}): { readonly realFilePath: string; readonly mimeType: string } {
  if (typeof input.rawPath !== 'string') {
    throw new security.SecurityError('SEC-03', 400, '缺少媒体文件路径参数 path');
  }

  const trimmedPath = input.rawPath.trim();
  if (trimmedPath.length === 0 || trimmedPath.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, '媒体文件路径不能为空或包含非法空字节');
  }
  if (checks.isAbsoluteOrDrivePath(trimmedPath) || path.isAbsolute(trimmedPath)) {
    throw new security.SecurityError('SEC-03', 403, `禁止传入绝对路径、反斜杠根或盘符：${trimmedPath}`);
  }

  const normalizedRel = trimmedPath.replace(/\\/gu, '/');
  const segments = normalizedRel.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new security.SecurityError('SEC-03', 403, `媒体路径包含非法目录穿越或空段：${trimmedPath}`);
    }
  }

  const extName = path.posix.extname(normalizedRel).toLowerCase();
  const mimeType = INBOX_MEDIA_EXT_MIME_MAP[extName];
  if (mimeType === undefined) {
    throw new security.SecurityError('SEC-03', 403, `仅允许读取白名单图片/音频/视频文件：${extName || '(无后缀)'}`);
  }

  if (typeof input.rawWorkspace === 'string' && input.rawWorkspace.trim().length > 0) {
    const cleanWsName = parseSafeMediaWorkspaceParam(input.rawWorkspace);
    const wsInfo = input.ctx.workspaces.getWorkspace(cleanWsName);
    if (wsInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${cleanWsName}`);
    }
    const realFilePath = security.resolveSafeWorkspacePath(wsInfo.root, normalizedRel);
    return { realFilePath, mimeType };
  }

  //M 放行数据目录下只读媒体子目录（channels/ 入站媒体 与 media-gen/ 原生生图配音输出），逐条经 realpath 校验边界。
  for (const dataSubdir of ['channels', 'media-gen'] as const) {
    const dirPrefix = `${dataSubdir}/`;
    if (!normalizedRel.startsWith(dirPrefix)) {
      continue;
    }
    const subRel = normalizedRel.slice(dirPrefix.length);
    const mediaDirRoot = path.join(input.ctx.resources.root, dataSubdir);
    if (!fsSync.existsSync(mediaDirRoot)) {
      throw new security.SecurityError('SEC-03', 404, `目标媒体目录不存在：${trimmedPath}`);
    }
    const realFilePath = security.resolveSafeWorkspacePath(mediaDirRoot, subRel);
    return { realFilePath, mimeType };
  }

  if (normalizedRel.startsWith('workspace/')) {
    const subRel = normalizedRel.slice('workspace/'.length);
    const defaultWs = input.ctx.workspaces.getWorkspace('default');
    if (defaultWs === undefined) {
      throw new security.SecurityError('SEC-03', 404, '默认工作区未登记');
    }
    const realFilePath = security.resolveSafeWorkspacePath(defaultWs.root, subRel);
    return { realFilePath, mimeType };
  }

  if (normalizedRel.startsWith('workspaces/')) {
    const rest = normalizedRel.slice('workspaces/'.length);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) {
      throw new security.SecurityError('SEC-03', 403, `非法工作区媒体路径：${trimmedPath}`);
    }
    const cleanWsName = parseSafeMediaWorkspaceParam(rest.slice(0, slashIdx));
    const subRel = rest.slice(slashIdx + 1);
    const wsInfo = input.ctx.workspaces.getWorkspace(cleanWsName);
    if (wsInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${cleanWsName}`);
    }
    const realFilePath = security.resolveSafeWorkspacePath(wsInfo.root, subRel);
    return { realFilePath, mimeType };
  }

  throw new security.SecurityError(
    'SEC-03',
    403,
    `仅允许读取 channels/、media-gen/ 或已授权工作区内的媒体文件：${trimmedPath}`,
  );
}

/**
 * 解析 HTTP `Range: bytes=start-end` 单区间请求头（支持音视频进度条拖动）。
 * @param rangeHeader 原始 Range 请求头文本。
 * @param fileSize 目标文件总字节数。
 * @returns 合法区间起止字节，无 Range 返回 undefined，非法区间返回 `'invalid'`。
 */
function parseByteRangeHeader(
  rangeHeader: string | string[] | undefined,
  fileSize: number,
): { readonly start: number; readonly end: number } | 'invalid' | undefined {
  let rawRange: string | undefined;
  if (typeof rangeHeader === 'string') {
    rawRange = rangeHeader.trim();
  }
  if (Array.isArray(rangeHeader) && typeof rangeHeader[0] === 'string') {
    rawRange = rangeHeader[0].trim();
  }
  if (rawRange === undefined || rawRange.length === 0) return undefined;

  const matched = SINGLE_BYTE_RANGE_RE.exec(rawRange);
  if (matched === null) return 'invalid';

  const start = Number(matched[1]);
  let end = fileSize - 1;
  if (matched[2] !== undefined && matched[2].length > 0) {
    end = Math.min(Number(matched[2]), fileSize - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= fileSize) {
    return 'invalid';
  }
  return { start, end };
}

/**
 * 注册机器人列表、模型健康度、系统设置读写重载与受控只读媒体流路由。
 * @param deps 路由共享依赖对象。
 */
export function registerSettingsRoutes(deps: routeTypes.WebApiRouteDeps): void {
  const app = deps.server.getFastify();

  //M 1. GET /api/bots：返回动态机器人名单（受 SEC-01 requireVerified 保护），自动附带 exclusive_bots 与 Spoke 合成远程 Bot。
  app.get('/api/bots', async (req) => {
    security.requireVerified(deps.server.getRequestAuth(req));
    const relaySvc = deps.ctx.get('relay');
    const bots: Array<
      ReturnType<typeof deps.ctx.bots.listBots>[number] & {
        readonly exclusiveHelper?: RelayExclusiveHelperInfo;             /** 可选外部 AI 独占接管摘要 */
        readonly isRemotePeer?: true;                                    /** 可选远程友机机器人标记 */
        readonly remoteStatus?: RemotePeerBotProfile['remoteStatus'];    /** 可选远程友机连接状态 */
      }
    > = deps.ctx.bots.listBots().map((botItem) => {
      const exclusiveHelper: RelayExclusiveHelperInfo | undefined = relaySvc?.getExclusiveHelperInfo(botItem.id);
      if (exclusiveHelper === undefined) return botItem;

      return {
        ...botItem,
        exclusiveHelper,
      };
    });
    const peerNodeSvc = deps.ctx.get('peerNode');
    const remoteBot = peerNodeSvc?.getRemoteBotProfile();
    if (remoteBot !== undefined && !bots.some((item) => item.id === remoteBot.id)) {
      bots.push(remoteBot);
    }
    return {
      ok: true,    /** 请求成功标志 */
      bots,        /** 配置中已注册的机器人列表（独占机器人含 exclusiveHelper，Spoke 含合成远程 Bot） */
    };
  });

  //M 1b. GET /api/models/health：查看各模型熔断冷却态、健康度与内存 Token 用量统计（受 SEC-01 requireVerified 保护）。
  app.get('/api/models/health', async (req) => {
    security.requireVerified(deps.server.getRequestAuth(req));
    const modelPiSvc = deps.ctx.get('modelPi');
    if (modelPiSvc === undefined) {
      return {
        ok: true,
        available: false,
        generatedAt: Date.now(),
        totalModels: 0,
        activeCooldownCount: 0,
        models: [],
      };
    }
    return {
      ok: true,
      available: true,
      ...modelPiSvc.getModelHealthSnapshot(),
    };
  });

  //M 5. GET /api/settings：返回经 SEC-02 严格脱敏后的配置快照（受 SEC-01 保护）。
  app.get('/api/settings', async (req) => {
    security.requireVerified(deps.server.getRequestAuth(req));
    const masked = security.maskSecretKeys(deps.ctx.resources.config.raw);
    const enriched = await replyAckMod.attachReplyAckToSettingsSnapshot({
      ctx: deps.ctx,
      maskedSettings: masked,
    });
    return {
      ok: true,              /** 查询成功标志 */
      settings: enriched,    /** 经 SEC-02 脱敏后的配置快照 */
    };
  });

  //M 6. POST /api/settings/reload：全量预校验（YAML/Checks/工作区权限/SEC-02）全部通过后再原子写盘与刷新内存。
  app.post('/api/settings/reload', async (req, reply) => {
    //G SEC-02：配置写与重载必须先通过 boss_admin 身份核验（禁止 worker_relay 改配置）。
    const auth = deps.server.getRequestAuth(req);
    security.assertConfigWriteAllowed(auth, 'settings');

    const body = req.body;
    let incomingYaml: string | undefined;
    if (checks.isRecord(body) && typeof body.yaml === 'string') {
      incomingYaml = body.yaml;
    }

    //M 分支 A：携带新 yaml 文本 -> 全部预校验通过 -> 回填 "***" 原子写盘 -> 刷新内存与广播重载。
    if (incomingYaml !== undefined) {
      let preview: checks.JimuConfig;
      try {
        preview = configIO.parseAndCheckConfigYaml(incomingYaml);
      } catch (error: unknown) {
        await reply.code(400).send({ ok: false, error: parsers.getErrorMessage(error) });
        return;
      }

      //G 在写盘之前预校验 server 改写权限、工作区路径及 SEC-02 供应商密钥。
      parsers.assertReloadAllowed(auth, deps.ctx.resources.config, preview, true);

      const written = configIO.writeConfigAtomic(
        deps.ctx.resources.configPath,
        incomingYaml,
        deps.ctx.resources.config.providers,
        deps.ctx.resources.config.raw,
      );
      deps.ctx.resources.applyConfig(written);
      await reply.code(200).send({
        ok: true,                                            /** 重载成功标志 */
        reloaded: true,                                      /** 内存配置已刷新标志 */
        written: true,                                       /** 新配置已原子落盘标志 */
        settings: security.maskSecretKeys(written.raw),      /** 脱敏后的最新配置快照 */
      });
      return;
    }

    //M 分支 B：仅重读磁盘 config.yaml -> 预校验失败保留旧内存配置与令牌不变。
    try {
      const previewDisk = configIO.readConfigFromDisk(deps.ctx.resources.configPath);
      parsers.assertReloadAllowed(auth, deps.ctx.resources.config, previewDisk, false);
      const reloaded = deps.ctx.resources.reloadConfig();
      await reply.code(200).send({
        ok: true,                                            /** 重载成功标志 */
        reloaded: true,                                      /** 内存配置已刷新标志 */
        written: false,                                      /** 未改写磁盘文件标志 */
        settings: security.maskSecretKeys(reloaded.raw),     /** 脱敏后的磁盘配置快照 */
      });
    } catch (error: unknown) {
      if (error instanceof security.SecurityError) {
        throw error;
      }
      await reply.code(400).send({ ok: false, error: parsers.getErrorMessage(error) });
    }
  });

  //M 7. GET /api/media/inbox：受 SEC-01 + SEC-03 严格保护的只读本地媒体流接口（支持 Range 拖动，禁穿越与 svg/html）。
  app.get('/api/media/inbox', async (req, reply) => {
    security.requireVerified(deps.server.getRequestAuth(req));
    let rawQuery: Record<string, unknown> = {};
    if (checks.isRecord(req.query)) {
      rawQuery = req.query;
    }

    try {
      const resolved = resolveSafeInboxMediaFile({
        ctx: deps.ctx,
        rawPath: rawQuery.path,
        rawWorkspace: rawQuery.workspace,
      });
      const fileStat = await fs.stat(resolved.realFilePath);
      if (!fileStat.isFile()) {
        await reply.code(404).send({ ok: false, error: 'media_not_found' });
        return;
      }
      if (fileStat.size > security.MAX_REMOTE_MEDIA_BYTES) {
        throw new security.SecurityError('SEC-05', 413, '媒体文件超出 32MB 安全传输上限');
      }

      const byteRange = parseByteRangeHeader(req.headers.range, fileStat.size);
      if (byteRange === 'invalid') {
        await reply
          .code(416)
          .header('content-range', `bytes */${String(fileStat.size)}`)
          .send({ ok: false, error: 'invalid_range' });
        return;
      }

      if (byteRange !== undefined && fileStat.size > 0) {
        const chunkLength = byteRange.end - byteRange.start + 1;
        return reply
          .code(206)
          .headers({
            'content-type': resolved.mimeType,
            'x-content-type-options': 'nosniff',
            'accept-ranges': 'bytes',
            'cache-control': 'private, max-age=300',
            'content-range': `bytes ${String(byteRange.start)}-${String(byteRange.end)}/${String(fileStat.size)}`,
            'content-length': String(chunkLength),
          })
          .send(fsSync.createReadStream(resolved.realFilePath, { start: byteRange.start, end: byteRange.end }));
      }

      return reply
        .code(200)
        .headers({
          'content-type': resolved.mimeType,
          'x-content-type-options': 'nosniff',
          'accept-ranges': 'bytes',
          'cache-control': 'private, max-age=300',
          'content-length': String(fileStat.size),
        })
        .send(fsSync.createReadStream(resolved.realFilePath));
    } catch (thrownErr: unknown) {
      if (thrownErr instanceof security.SecurityError) {
        throw thrownErr;
      }
      if (checks.isRecord(thrownErr) && thrownErr.code === 'ENOENT') {
        await reply.code(404).send({ ok: false, error: 'media_not_found' });
        return;
      }
      throw thrownErr;
    }
  });
}
