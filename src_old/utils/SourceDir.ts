/**
 * 源码根目录识别工具：固定 JimuBots 后端源码目录为 `src`，防止把 `web/src/` 等前端路径误判为后端源码。
 */

/** JimuBots 后端源码固定目录名。 */
export const SOURCE_DIR = 'src';

/** 需要排除的前端或依赖目录段（位于 src 之前时不得视为后端源码）。 */
const NON_BACKEND_PREFIX_SEGMENTS = new Set([
  'web',             /** 前端 Web 应用目录 */
  'frontend',        /** 通用前端目录 */
  'client',          /** 客户端源码目录 */
  'node_modules',    /** 第三方依赖目录 */
]);

/**
 * 将路径统一为正斜杠，便于跨平台一致切段。
 * @param rawPath 原始路径字符串。
 * @returns 归一化后的正斜杠路径。
 */
function normalizeSlashes(rawPath: string): string {
  return rawPath.replace(/\\/gu, '/');
}

/**
 * 检查 `src/` 之前的路径段是否落在前端或第三方依赖目录下。
 * @param prefix `src/` 之前的路径前缀。
 * @returns 存在排除目录段时返回 true。
 */
function hasExcludedPrefix(prefix: string): boolean {
  const segments = prefix.split('/');
  for (const segment of segments) {
    //G 命中 web / frontend / client / node_modules 任一排除段，即非后端源码。
    if (NON_BACKEND_PREFIX_SEGMENTS.has(segment)) return true;
  }
  return false;
}

/**
 * 查找路径中后端源码根 `src/` 的起始下标；若命中 `web/src/` 或不含后端 `src/` 则返回 -1。
 * @param filePath 待判定文件路径（支持正反斜杠）。
 * @returns 归一化路径中 `src/` 的起始字符索引，不匹配返回 -1。
 */
export function getSourceStart(filePath: string): number {
  //G 空串直接返回未命中。
  if (filePath.length === 0) return -1;

  const normalized = normalizeSlashes(filePath);
  const rootPrefix = `${SOURCE_DIR}/`;
  //M 相对路径已以 src/ 开头，直接从索引 0 命中。
  if (normalized.startsWith(rootPrefix)) return 0;

  //M 逐个扫描 `/src/` 出现位置，过滤前端或依赖子目录下的 src/ 误命中。
  const token = `/${SOURCE_DIR}/`;
  let cursor = normalized.indexOf(token);
  while (cursor >= 0) {
    const prefix = normalized.slice(0, cursor);
    //G 前缀包含 web/frontend/client/node_modules 时属于前端或依赖源码，跳过避免误判。
    if (!hasExcludedPrefix(prefix)) return cursor + 1;

    cursor = normalized.indexOf(token, cursor + 1);
  }
  return -1;
}

/**
 * 将合法后端源码路径截取为以 `src/` 开头的标准相对路径。
 * @param filePath 原始文件路径。
 * @returns 标准相对路径；不属于后端源码时返回 undefined。
 */
export function getBackendRelPath(filePath: string): string | undefined {
  const start = getSourceStart(filePath);
  //G 非后端源码路径返回 undefined，防止后续规则误切路径。
  if (start < 0) return undefined;

  return normalizeSlashes(filePath).slice(start);
}
