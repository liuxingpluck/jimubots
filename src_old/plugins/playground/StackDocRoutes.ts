/**
 * JimuBots #266 独立实验调用栈文档页面与运行时合流 API 路由（src/plugins/playground/StackDocRoutes.ts）：
 * 1. 同源挂载 `/stack-doc`（RFC 3986 相对 302）、`/stack-doc/`（no-store + 严格 CSP）与 `/stack-doc/assets/*`（SEC-03 校验链）；
 * 2. 提供 `GET /api/playground/stack-doc` 与 `GET /api/playground/stack-doc/sessions` 受 SEC-01 保护的只读诊断接口；
 * 3. 通过 `ctx.serial('stackdoc/collect', req)` 事件桥从 `trace` 采集运行时跨度（零跨插件导入），`trace` 关闭时自动降级 `static_only`。
 */
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type * as cordis from 'cordis';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import type {
  StackDocBundle,
  StackDocChain,
  StackDocChainId,
  StackDocCollectRequest,
} from '../../types/StackDoc.ts';
import * as security from '../../utils/Security.ts';
import * as stackDocMerge from '../../utils/StackDocMerge.ts';

/** 注册 StackDoc 路由的单对象入参（遵循 `#783`）。 */
export interface RegisterStackDocRoutesInput {
  readonly ctx: cordis.Context;         /** Cordis 上下文句柄 */
  readonly server: JimuHttpServer;      /** Fastify 5 HTTP 服务实例 */
  readonly stackDocDistDir?: string;    /** 可选显式覆盖 dist/stack-doc 产物目录（测试用） */
  readonly sourceRoot?: string;         /** 可选显式配置的本机源码根路径（用于 VS Code 跳转） */
}

/** `/stack-doc/` 页面严格 CSP 响应头（内联 application/json 脚本不被执行，不受阻拦）。 */
export const STACK_DOC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; "
  + "connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'";

/** API 响应体字节硬上限（2 MiB）。 */
const MAX_API_RESPONSE_BYTES = 2 * 1024 * 1024;

/** 合法 `sessionId` 格式白名单正则。 */
const VALID_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/u;

/** `/stack-doc/assets/*` 允许的静态资源扩展名白名单（SEC-03）。 */
const ALLOWED_ASSET_EXTS = new Set<string>(['.js', '.css', '.svg', '.woff2']);

/** 允许扩展名到 MIME 类型映射。 */
const ASSET_MIME_MAP: Readonly<Record<string, string>> = {
  '.js': 'application/javascript; charset=utf-8',    /** IIFE 打包脚本 */
  '.css': 'text/css; charset=utf-8',                 /** 样式表 */
  '.svg': 'image/svg+xml',                           /** 矢量图标 */
  '.woff2': 'font/woff2',                            /** Web 字体 */
};

/** 静态资产路径编码穿越预检正则（拦 `%00`/`%2e`/`%2f`/`%5c`）。 */
const FORBIDDEN_ASSET_ENCODINGS_RE = /%(?:00|2e|2f|5c)/iu;

/** 解析后的外部 StackDoc 插件包目录及其来源标识。 */
export interface ResolvedStackDocLocation {
  readonly dir: string;                                         /** 包含 index.html 或静态快照的目录绝对路径 */
  readonly source: 'custom' | 'data-plugins' | 'dev-dist';      /** 目录命中来源（绝不暴露宿主机绝对路径） */
}

/** 外部 StackDoc 插件清单结构（`plugin.json`）。 */
export interface StackDocPluginManifest {
  readonly name: string;            /** 插件包唯一标识 */
  readonly displayName: string;     /** 插件展示名称 */
  readonly version: string;         /** 插件语义版本号 */
  readonly entry: string;           /** 入口页面文件名 */
  readonly route: string;           /** 挂载路由前缀 */
  readonly type: string;            /** 插件分类标识 */
}

/**
 * 检查目标目录是否包含有效的 StackDoc 静态产物（`index.html` 或 `stack-doc.static.json`）。
 * @param dir 待检测目录绝对路径。
 * @returns 目录包含产物返回 true。
 */
function hasStackDocArtifacts(dir: string): boolean {
  return (
    fsSync.existsSync(path.join(dir, 'index.html'))
    || fsSync.existsSync(path.join(dir, 'stack-doc.static.json'))
  );
}

/**
 * 按优先级解析外部 StackDoc 插件包目录及来源：
 * 1. `customDir`（测试/配置覆盖）；
 * 2. `<dataDir>/plugins/stack-doc/`（外部可导入插件标准安装位，严禁依赖 runtime/）；
 * 3. `dist/stack-doc/`（开发态构建产物回退）。
 * @param customDir 可选测试覆盖目录。
 * @param dataDir 可选 JimuBots 数据根目录（`ctx.resources.root`）。
 * @returns 命中位置与来源；未找到返回 null。
 */
export function resolveStackDocLocation(customDir?: string, dataDir?: string): ResolvedStackDocLocation | null {
  if (customDir !== undefined && customDir.trim().length > 0) {
    const resolved = path.resolve(customDir);
    if (hasStackDocArtifacts(resolved)) return { dir: resolved, source: 'custom' };

    return null;
  }

  if (dataDir !== undefined && dataDir.trim().length > 0) {
    const pluginDir = path.join(path.resolve(dataDir), 'plugins', 'stack-doc');
    if (hasStackDocArtifacts(pluginDir)) return { dir: pluginDir, source: 'data-plugins' };
  }

  const devCandidates = [
    path.resolve(process.cwd(), 'dist', 'stack-doc'),
    path.resolve(import.meta.dirname, '..', '..', '..', 'dist', 'stack-doc'),
  ];
  for (const dir of devCandidates) {
    if (hasStackDocArtifacts(dir)) return { dir, source: 'dev-dist' };
  }
  return null;
}

/**
 * 解析 StackDoc 产物目录绝对路径（优先 `<dataDir>/plugins/stack-doc/`，其次开发态 `dist/stack-doc/`）。
 * @param customDir 可选测试覆盖目录。
 * @param dataDir 可选 JimuBots 数据根目录（`ctx.resources.root`）。
 * @returns 包含 `index.html` 或 `stack-doc.static.json` 的目录绝对路径；未找到返回 null。
 */
export function resolveStackDocDistDir(customDir?: string, dataDir?: string): string | null {
  const located = resolveStackDocLocation(customDir, dataDir);
  if (located === null) return null;

  return located.dir;
}

/**
 * 安全读取插件目录下的 `plugin.json` 清单文件（不存在或损坏返回 null）。
 * @param distDir StackDoc 插件包根目录。
 * @returns 解析后的插件清单或 null。
 */
async function readPluginManifest(distDir: string): Promise<StackDocPluginManifest | null> {
  try {
    const safeFile = security.resolveSafeWorkspacePath(distDir, 'plugin.json');
    const text = await fs.readFile(safeFile, 'utf8');
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.name !== 'string' || typeof parsed.version !== 'string') return null;

    let displayName = parsed.name;
    if (typeof parsed.displayName === 'string' && parsed.displayName.trim().length > 0) {
      displayName = parsed.displayName.trim();
    }
    let entry = 'index.html';
    if (typeof parsed.entry === 'string' && parsed.entry.trim().length > 0) {
      entry = parsed.entry.trim();
    }
    let route = '/stack-doc/';
    if (typeof parsed.route === 'string' && parsed.route.trim().length > 0) {
      route = parsed.route.trim();
    }
    let pluginType = 'external-inspector-plugin';
    if (typeof parsed.type === 'string' && parsed.type.trim().length > 0) {
      pluginType = parsed.type.trim();
    }
    return {
      name: parsed.name,
      displayName,
      version: parsed.version,
      entry,
      route,
      type: pluginType,
    };
  } catch {
    return null;
  }
}

/**
 * 提取请求 URL 的查询串后缀（含前导 `?`；无则返回空串）。
 * @param rawUrl 原始请求 URL。
 * @returns 查询串或空串。
 */
function getQuerySuffix(rawUrl: string): string {
  const idx = rawUrl.indexOf('?');
  if (idx < 0) return '';

  return rawUrl.slice(idx);
}

/**
 * 校验并按 SEC-03 发送 `/stack-doc/assets/*` 下的静态资产文件。
 * @param distDir `dist/stack-doc` 根目录。
 * @param rawWildcard Fastify 捕获的通配相对路径。
 * @param reply Fastify 响应对象。
 */
async function serveStackDocAsset(distDir: string, rawWildcard: string, reply: FastifyReply): Promise<void> {
  if (rawWildcard.length === 0 || rawWildcard.includes('\0') || FORBIDDEN_ASSET_ENCODINGS_RE.test(rawWildcard)) {
    await reply.code(403).send({ ok: false, error: { code: 'SEC-03', message: '非法静态资源路径' } });
    return;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawWildcard);
  } catch {
    await reply.code(403).send({ ok: false, error: { code: 'SEC-03', message: '非法 URL 编码路径' } });
    return;
  }
  if (decodedPath.includes('\0') || decodedPath.includes('..') || decodedPath.includes('\\')) {
    await reply.code(403).send({ ok: false, error: { code: 'SEC-03', message: '禁止路径穿越或非法字符' } });
    return;
  }

  const assetsBaseDir = path.join(distDir, 'assets');
  if (!fsSync.existsSync(assetsBaseDir)) {
    await reply.code(404).send({ ok: false, error: { code: 'NOT_FOUND', message: '静态资源目录不存在' } });
    return;
  }

  let safePath: string;
  try {
    safePath = security.resolveSafeWorkspacePath(assetsBaseDir, decodedPath);
  } catch (err: unknown) {
    if (err instanceof security.SecurityError && err.statusCode === 404) {
      await reply.code(404).send({ ok: false, error: { code: 'NOT_FOUND', message: '静态资源不存在' } });
      return;
    }
    await reply.code(403).send({ ok: false, error: { code: 'SEC-03', message: '静态资源路径越界' } });
    return;
  }

  const realBase = await fs.realpath(assetsBaseDir);
  const realTarget = await fs.realpath(safePath);
  let prefix = `${realBase}${path.sep}`;
  if (realBase.endsWith(path.sep)) {
    prefix = realBase;
  }
  if (!realTarget.startsWith(prefix)) {
    await reply.code(403).send({ ok: false, error: { code: 'SEC-03', message: '符号链接越界已拦截' } });
    return;
  }

  const ext = path.extname(realTarget).toLowerCase();
  if (!ALLOWED_ASSET_EXTS.has(ext)) {
    await reply.code(403).send({ ok: false, error: { code: 'SEC-03', message: '不允许的静态资源扩展名' } });
    return;
  }

  const stat = await fs.stat(realTarget);
  if (!stat.isFile()) {
    await reply.code(404).send({ ok: false, error: { code: 'NOT_FOUND', message: '目标非普通文件' } });
    return;
  }

  const content = await fs.readFile(realTarget);
  void reply.header('content-type', ASSET_MIME_MAP[ext] ?? 'application/octet-stream');
  void reply.header('cache-control', 'public, max-age=31536000, immutable');
  void reply.header('x-content-type-options', 'nosniff');
  await reply.code(200).send(content);
}

/**
 * 安全读取磁盘上的 `stack-doc.static.json` 静态数据包。
 * @param distDir `dist/stack-doc` 根目录。
 * @returns 解析后的 `StackDocBundle`；缺失或损坏返回 null。
 */
async function readStaticBundle(distDir: string): Promise<StackDocBundle | null> {
  try {
    const safeFile = security.resolveSafeWorkspacePath(distDir, 'stack-doc.static.json');
    const text = await fs.readFile(safeFile, 'utf8');
    const parsed = JSON.parse(text) as StackDocBundle;
    if (parsed.meta?.schemaVersion !== 1 || !Array.isArray(parsed.chains)) return null;

    return parsed;
  } catch {
    return null;
  }
}

/**
 * 当合流后数据包序列化体积超过 2 MiB 时，自动裁减非静态节点并在 `meta.warnings` 中说明。
 * @param bundle 待发送的数据包。
 * @returns 控制在 2 MiB 以内的数据包。
 */
function enforceBundleSizeCap(bundle: StackDocBundle): StackDocBundle {
  const rawPayload = JSON.stringify({ ok: true, bundle });
  if (Buffer.byteLength(rawPayload, 'utf8') <= MAX_API_RESPONSE_BYTES) return bundle;

  const trimmedChains: StackDocChain[] = bundle.chains.map((chain) => {
    const trimmedNodes = chain.nodes.slice(0, 600).map((node) => ({
      ...node,
      paramsBefore: null,
      paramsAfter: null,
      paramDiff: node.paramDiff.slice(0, 8),
    }));
    return {
      ...chain,
      nodes: trimmedNodes,
    };
  });

  return {
    ...bundle,
    meta: {
      ...bundle.meta,
      warnings: [
        ...bundle.meta.warnings,
        '响应体超过 2 MiB 上限，已自动裁剪部分运行时参数快照以保护内存',
      ],
    },
    chains: trimmedChains,
  };
}

/**
 * 校验 `/api/playground/stack-doc` 访问身份（401 未登录；403 guest / worker_relay；返回是否为 BossAdmin）。
 * @param auth 请求鉴权上下文。
 * @returns 是否具备 BossAdmin 权限。
 */
function verifyStackDocApiAccess(auth: security.AuthContext): boolean {
  security.requireVerified(auth);
  if (auth.role === 'guest' || auth.role === 'worker_relay') {
    throw new security.SecurityError('SEC-01', 403, '当前角色无权访问调用栈诊断接口');
  }
  return auth.role === 'boss_admin';
}

/**
 * 动态解析当前仓库源码根目录（POSIX 斜杠格式，零硬编码路径）：
 * 仅在已核验的本机回环管理员请求中使用，供「在 VS Code 打开」按钮拼接 `vscode://file/...`。
 * 优先级：显式插件配置 `playground.source_root` > `config.raw.playground.source_root` >
 * `process.env.JIMUBOTS_SOURCE_ROOT` > 含 `src/Main.ts` 的 `process.cwd()` > 模块上级仓库根。
 * @param ctx Cordis 上下文句柄。
 * @param configuredSourceRoot 可选插件配置传入的源码根目录。
 * @returns POSIX 格式的源码根绝对路径；无法确定返回空串。
 */
export function resolveLocalSourceRoot(ctx: cordis.Context, configuredSourceRoot?: string): string {
  const normalizePosix = (raw: string): string => path.resolve(raw).replaceAll('\\', '/').replace(/\/+$/u, '');
  const isValidRepoDir = (dir: string): boolean => fsSync.existsSync(path.join(dir, 'src', 'Main.ts'));

  const explicitCandidates: string[] = [];
  if (configuredSourceRoot !== undefined && configuredSourceRoot.trim().length > 0) {
    explicitCandidates.push(configuredSourceRoot.trim());
  }
  const rawCfg = ctx.get('resources')?.config.raw;
  if (rawCfg !== undefined && typeof rawCfg === 'object' && rawCfg !== null && !Array.isArray(rawCfg)) {
    const rawPg = rawCfg.playground;
    if (typeof rawPg === 'object' && rawPg !== null && !Array.isArray(rawPg)) {
      const pgRec = rawPg as Record<string, unknown>;
      if (typeof pgRec.source_root === 'string' && pgRec.source_root.trim().length > 0) {
        explicitCandidates.push(pgRec.source_root.trim());
      }
      if (typeof pgRec.sourceRoot === 'string' && pgRec.sourceRoot.trim().length > 0) {
        explicitCandidates.push(pgRec.sourceRoot.trim());
      }
    }
  }
  const envRoot = process.env.JIMUBOTS_SOURCE_ROOT;
  if (typeof envRoot === 'string' && envRoot.trim().length > 0) {
    explicitCandidates.push(envRoot.trim());
  }

  for (const candidate of explicitCandidates) {
    if (fsSync.existsSync(candidate)) return normalizePosix(candidate);
  }

  const autoCandidates = [
    process.cwd(),
    path.resolve(import.meta.dirname, '..', '..', '..'),
  ];
  for (const candidate of autoCandidates) {
    if (isValidRepoDir(candidate)) return normalizePosix(candidate);
  }
  return '';
}

/**
 * 向 Fastify 5 服务挂载 `/stack-doc` 页面与 `/api/playground/stack-doc*` 运行时合流诊断接口。
 * @param input Cordis 上下文、HTTP 服务实例与可选产物目录覆盖。
 */
export function registerStackDocRoutes(input: RegisterStackDocRoutesInput): void {
  const { ctx, server, stackDocDistDir, sourceRoot: configuredSourceRoot } = input;
  const app = server.getFastify();
  const dataDir = ctx.get('resources')?.root;

  //M 1. GET /stack-doc：RFC 3986 相对 302 跳转（兼容 /v8/stack-doc -> /v8/stack-doc/）。
  app.get('/stack-doc', async (req: FastifyRequest, reply: FastifyReply) => {
    const querySuffix = getQuerySuffix(req.url);
    if (/[\r\n\0]/u.test(querySuffix)) {
      await reply.code(400).send({ ok: false, error: { code: 'BAD_INPUT', message: '非法查询串' } });
      return;
    }
    await reply.redirect(`stack-doc/${querySuffix}`, 302);
  });

  //M 2. GET /stack-doc/ 与 /stack-doc/index.html：返回内联静态 JSON 的独立实验页面。
  const serveIndex = async (_req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const distDir = resolveStackDocDistDir(stackDocDistDir, dataDir);
    if (distDir === null) {
      await reply.code(503).send({
        ok: false,
        error: {
          code: 'STACK_DOC_NOT_BUILT',
          message: '未找到外部 stack-doc 插件包（<dataDir>/plugins/stack-doc/ 或 dist/stack-doc/），请运行 bun run build:stack-doc',
        },
      });
      return;
    }
    let safeIndex: string;
    try {
      safeIndex = security.resolveSafeWorkspacePath(distDir, 'index.html');
    } catch {
      await reply.code(404).send({ ok: false, error: { code: 'NOT_FOUND', message: '缺少 index.html' } });
      return;
    }
    const html = await fs.readFile(safeIndex);
    void reply.header('content-type', 'text/html; charset=utf-8');
    void reply.header('cache-control', 'no-store');
    void reply.header('content-security-policy', STACK_DOC_CSP);
    void reply.header('x-content-type-options', 'nosniff');
    await reply.code(200).send(html);
  };

  app.get('/stack-doc/', serveIndex);
  app.get('/stack-doc/index.html', serveIndex);

  //M 3. GET /stack-doc/assets/*：SEC-03 严格路径边界、realpath 与扩展名白名单。
  app.get('/stack-doc/assets/*', async (req: FastifyRequest, reply: FastifyReply) => {
    const distDir = resolveStackDocDistDir(stackDocDistDir, dataDir);
    if (distDir === null) {
      await reply.code(404).send({ ok: false, error: { code: 'STACK_DOC_NOT_BUILT', message: '产物目录不存在' } });
      return;
    }
    const params = req.params as { '*'?: string };
    const wildcard = params['*'] ?? '';
    await serveStackDocAsset(distDir, wildcard, reply);
  });

  //M 4. GET /api/playground/stack-doc?chain=boot|turn&sessionId=<id>&maxSteps=<n>
  app.get('/api/playground/stack-doc', async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = server.getRequestAuth(req);
    const isBossAdmin = verifyStackDocApiAccess(auth);
    void reply.header('cache-control', 'no-store');

    const query = (req.query ?? {}) as Record<string, unknown>;
    const rawChain = query.chain;
    if (rawChain !== 'boot' && rawChain !== 'turn') {
      await reply.code(400).send({
        ok: false,
        error: { code: 'BAD_INPUT', message: '参数 chain 必填且仅允许 boot 或 turn' },
      });
      return;
    }
    const chainId: StackDocChainId = rawChain;

    let sessionId = '';
    if (query.sessionId !== undefined && query.sessionId !== '') {
      if (typeof query.sessionId !== 'string' || !VALID_SESSION_ID_RE.test(query.sessionId)) {
        await reply.code(400).send({
          ok: false,
          error: { code: 'BAD_INPUT', message: '参数 sessionId 格式非法（仅允许 1~128 位字母/数字/_/-）' },
        });
        return;
      }
      sessionId = query.sessionId;
    }

    let turnId = '';
    if (query.turnId !== undefined && query.turnId !== '') {
      if (typeof query.turnId !== 'string' || !VALID_SESSION_ID_RE.test(query.turnId)) {
        await reply.code(400).send({
          ok: false,
          error: { code: 'BAD_INPUT', message: '参数 turnId 格式非法（仅允许 1~128 位字母/数字/_/-）' },
        });
        return;
      }
      turnId = query.turnId;
    }

    let maxSteps: number | undefined;
    if (query.maxSteps !== undefined && query.maxSteps !== '') {
      const parsedSteps = Number(query.maxSteps);
      if (!Number.isSafeInteger(parsedSteps) || parsedSteps < 1 || parsedSteps > 9999) {
        await reply.code(400).send({
          ok: false,
          error: { code: 'BAD_INPUT', message: '参数 maxSteps 必须为 1~9999 的整数' },
        });
        return;
      }
      maxSteps = parsedSteps;
    }

    const distDir = resolveStackDocDistDir(stackDocDistDir, dataDir);
    if (distDir === null) {
      await reply.code(503).send({
        ok: false,
        error: { code: 'STACK_DOC_NOT_BUILT', message: '静态调用栈快照未构建' },
      });
      return;
    }
    const staticBundle = await readStaticBundle(distDir);
    if (staticBundle === null) {
      await reply.code(503).send({
        ok: false,
        error: { code: 'STATIC_BUNDLE_INVALID', message: '无法读取或解析 stack-doc.static.json' },
      });
      return;
    }

    //G 非 BossAdmin 已核验用户安全降级为纯静态 AST 视图，绝不暴露运行时跨度与参数。
    if (!isBossAdmin) {
      const staticOnlyBundle: StackDocBundle = {
        ...staticBundle,
        evidenceMode: 'static_only',
        downgradeReason: 'insufficient_role',
      };
      await reply.code(200).send({ ok: true, bundle: staticOnlyBundle });
      return;
    }

    let localSourceRoot = '';
    if (auth.isLocal) {
      localSourceRoot = resolveLocalSourceRoot(ctx, configuredSourceRoot);
    }
    const revealSecrets =
      isBossAdmin
      && auth.isLocal
      && (query.revealSecrets === '1' || query.revealSecrets === 'true');

    const collectReq: StackDocCollectRequest = {
      chainId,
      sessionId,
      ...(turnId.length > 0 && { turnId }),
      ...(revealSecrets && { revealSecrets: true }),
      maxSpans: 1024,
      spans: [],
      nodeParams: [],
      pluginOrder: [],
      recentSessions: [],
      recentTurns: [],
      responded: false,
    };
    await ctx.serial('stackdoc/collect', collectReq);

    if (!collectReq.responded) {
      const downgraded: StackDocBundle = {
        ...staticBundle,
        evidenceMode: 'static_only',
        downgradeReason: 'trace_disabled',
        ...(localSourceRoot.length > 0 && { sourceRoot: localSourceRoot }),
      };
      await reply.code(200).send({ ok: true, bundle: downgraded });
      return;
    }

    let resolvedSessionId = sessionId;
    let resolvedTurnId = turnId;
    if (chainId === 'turn' && resolvedTurnId.length > 0) {
      const matchedTurn = (collectReq.recentTurns ?? []).find((item) => item.turnId === resolvedTurnId);
      if (matchedTurn !== undefined && matchedTurn.sessionId.length > 0) {
        resolvedSessionId = matchedTurn.sessionId;
      }
    }
    if (chainId === 'turn' && resolvedTurnId.length === 0 && resolvedSessionId.length === 0) {
      const latestTurn = (collectReq.recentTurns ?? [])[0];
      if (latestTurn !== undefined) {
        resolvedTurnId = latestTurn.turnId;
        resolvedSessionId = latestTurn.sessionId;
      }
      if (latestTurn === undefined && collectReq.recentSessions.length > 0) {
        resolvedSessionId = collectReq.recentSessions[0].sessionId;
      }
    }

    const mergedChains: StackDocChain[] = staticBundle.chains.map((chain) => {
      if (chain.chainId !== chainId) return chain;

      return stackDocMerge.mergeStackDocChain({
        staticChain: chain,
        spans: collectReq.spans,
        nodeParams: collectReq.nodeParams,
        pluginOrder: collectReq.pluginOrder,
        bootArgv: collectReq.bootArgv,
        sessionId: resolvedSessionId,
        ...(resolvedTurnId.length > 0 && { turnId: resolvedTurnId }),
        ...(revealSecrets && { revealSecrets: true }),
        maxSteps,
      });
    });

    const mergedBundle = enforceBundleSizeCap({
      ...staticBundle,
      chains: mergedChains,
      evidenceMode: 'runtime_merged',
      downgradeReason: '',
      ...(localSourceRoot.length > 0 && { sourceRoot: localSourceRoot }),
      ...(collectReq.bootSummary !== undefined && { bootSummary: collectReq.bootSummary }),
      ...(revealSecrets && { secretsRevealed: true }),
    });
    await reply.code(200).send({ ok: true, bundle: mergedBundle });
  });

  //M 5. GET /api/playground/stack-doc/sessions?limit=20（仅限 BossAdmin）
  app.get('/api/playground/stack-doc/sessions', async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = server.getRequestAuth(req);
    security.requireBossAdmin(auth);
    void reply.header('cache-control', 'no-store');

    const query = (req.query ?? {}) as Record<string, unknown>;
    let limit = 20;
    if (query.limit !== undefined && query.limit !== '') {
      const parsed = Number(query.limit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
        await reply.code(400).send({
          ok: false,
          error: { code: 'BAD_INPUT', message: '参数 limit 必须为 1~100 的整数' },
        });
        return;
      }
      limit = parsed;
    }

    const collectReq: StackDocCollectRequest = {
      chainId: 'turn',
      sessionId: '',
      maxSpans: 1,
      listSessionsOnly: true,
      sessionLimit: limit,
      spans: [],
      nodeParams: [],
      pluginOrder: [],
      recentSessions: [],
      recentTurns: [],
      responded: false,
    };
    await ctx.serial('stackdoc/collect', collectReq);

    await reply.code(200).send({
      ok: true,
      traceEnabled: collectReq.responded,
      sessions: collectReq.recentSessions,
      turns: collectReq.recentTurns ?? [],
      bootSummary: collectReq.bootSummary ?? null,
    });
  });

  //M 6. GET /api/playground/stack-doc/manifest：返回当前已安装外部插件包清单与来源（仅本机回环管理员附带 sourceRoot）。
  app.get('/api/playground/stack-doc/manifest', async (req: FastifyRequest, reply: FastifyReply) => {
    const auth = server.getRequestAuth(req);
    const isBossAdmin = verifyStackDocApiAccess(auth);
    void reply.header('cache-control', 'no-store');

    const located = resolveStackDocLocation(stackDocDistDir, dataDir);
    if (located === null) {
      await reply.code(404).send({
        ok: false,
        error: { code: 'STACK_DOC_NOT_BUILT', message: '未检测到外部 stack-doc 插件包' },
      });
      return;
    }
    const manifest = await readPluginManifest(located.dir);
    let localSourceRoot = '';
    if (isBossAdmin && auth.isLocal) {
      localSourceRoot = resolveLocalSourceRoot(ctx, configuredSourceRoot);
    }
    await reply.code(200).send({
      ok: true,
      source: located.source,
      manifest,
      ...(localSourceRoot.length > 0 && { sourceRoot: localSourceRoot }),
    });
  });
}
