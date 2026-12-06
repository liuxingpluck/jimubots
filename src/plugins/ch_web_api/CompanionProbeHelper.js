// @ts-check
/**
 * 积木 AI 本地伴生程序状态探活辅助模块（归属 ch_web_api 插件目录）：
 * 1. 核心职责：并发探测本机 127.0.0.1 伴生微服务（aobb-dock / aobb-vision / magpie / vgr-memory）
 *    在线状态与响应延迟（800ms 硬超时保护，绝不阻塞主进程）；
 * 2. 安全边界：仅返回回环端口元信息与可达状态，绝不泄露宿主机磁盘绝对路径或敏感密钥；
 * 3. 核心导出：probeCompanionPrograms（供 ApiRoutes.js 的 GET /api/programs 调用）。
 */

/** 单次伴生程序 HTTP 健康探活超时毫秒上限。 */
const PROBE_TIMEOUT_MS = 800;

/**
 * 固定纳管的本机伴生微服务探测清单。
 * @type {readonly {
 *   readonly name: string,
 *   readonly title: string,
 *   readonly category: string,
 *   readonly url: string,
 *   readonly healthUrl: string,
 *   readonly acceptUnauthorized?: boolean,
 * }[]}
 */
const COMPANION_TARGETS = [
  {
    name: 'aobb-dock',
    title: 'AOBB 多开浏览器底座',
    category: 'browser',
    url: 'http://127.0.0.1:30098',
    healthUrl: 'http://127.0.0.1:30098/api/v1/health',
  },
  {
    name: 'aobb-vision',
    title: 'AOBB 视觉识别服务',
    category: 'vision',
    url: 'http://127.0.0.1:30099',
    healthUrl: 'http://127.0.0.1:30099/api/v1/health',
  },
  {
    name: 'magpie',
    title: 'Magpie 模型聚合网关',
    category: 'model',
    url: 'http://127.0.0.1:3425',
    healthUrl: 'http://127.0.0.1:3425/v1/models',
    acceptUnauthorized: true,
  },
  {
    name: 'vgr-memory',
    title: 'VGR 本地记忆引擎',
    category: 'memory',
    url: 'http://127.0.0.1:30188',
    healthUrl: 'http://127.0.0.1:30188/health',
  },
];

/**
 * 探测单个伴生微服务 HTTP 存活状态（严格限制 800ms 超时）。
 * @param {{ readonly target: typeof COMPANION_TARGETS[number], readonly timeoutMs: number }} input 目标与超时。
 * @returns {Promise<{
 *   readonly name: string,
 *   readonly title: string,
 *   readonly category: string,
 *   readonly url: string,
 *   readonly healthUrl: string,
 *   readonly online: boolean,
 *   readonly status: 'online' | 'offline',
 *   readonly statusCode: number,
 *   readonly latencyMs: number,
 * }>} 单个伴生服务探活摘要。
 */
async function probeSingleTarget(input) {
  const startedAt = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, input.timeoutMs);

  let online = false;                                                          // 服务是否健康可达
  let statusCode = 0;                                                          // HTTP 响应状态码（未连通为 0）
  try {
    const resp = await fetch(input.target.healthUrl, {
      method: 'GET',
      signal: controller.signal,
    });
    statusCode = resp.status;
    if (resp.ok || (input.target.acceptUnauthorized === true && resp.status === 401)) {
      online = true;
    }
  } catch {
    online = false;
  } finally {
    clearTimeout(timer);
  }

  let status = /** @type {'online' | 'offline'} */ ('offline');                // 规范化在线状态字符串
  if (online) {
    status = 'online';
  }
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  return {
    name: input.target.name,
    title: input.target.title,
    category: input.target.category,
    url: input.target.url,
    healthUrl: input.target.healthUrl,
    online,
    status,
    statusCode,
    latencyMs,
  };
}

/**
 * 并发探活本机所有已知伴生程序并返回标准响应载荷（用于 GET /api/programs）。
 * 调用方：由 src/plugins/ch_web_api/ApiRoutes.js（GET /api/programs）调用。
 * @param {{ readonly timeoutMs?: number }} [input] 可选覆盖探测超时毫秒数（默认 800ms）。
 * @returns {Promise<{
 *   readonly ok: true,
 *   readonly count: number,
 *   readonly programs: ReadonlyArray<Awaited<ReturnType<typeof probeSingleTarget>>>,
 * }>} 伴生程序在线探测列表。
 */
export async function probeCompanionPrograms(input = {}) {
  let timeoutMs = PROBE_TIMEOUT_MS;
  if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
    timeoutMs = Math.min(2000, Math.floor(input.timeoutMs));
  }
  const programs = await Promise.all(
    COMPANION_TARGETS.map((target) => probeSingleTarget({ target, timeoutMs })),
  );
  return {
    ok: true,
    count: programs.length,
    programs,
  };
}
