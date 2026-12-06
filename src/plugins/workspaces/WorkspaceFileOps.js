// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）安全文件清单操作工具：
 * 校验相对子路径、跳 `.git` / `node_modules` 与敏感文件，限制深度与条数上限（零宿主机绝对路径暴露）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as pathGuard from '../../utils/PathGuard.js';
import * as helpers from './WorkspaceHelpers.js';

const MAX_SUBPATH_DEPTH = 10;
const MAX_FILE_ENTRIES = 200;

/**
 * 校验相对子路径安全性、深度与跳过目录过滤。
 * @param {{ readonly rawSubPath?: string }} input 可选子路径。
 * @returns {{ readonly segments: string[], readonly relBase: string }} 校验后的相对路径段与基路径。
 */
function parseAndValidateSubpath(input) {
  let rawSub = '.';                                                             // 待解析的相对子路径
  if (typeof input.rawSubPath === 'string' && input.rawSubPath.length > 0) rawSub = input.rawSubPath;
  const segments = pathGuard.校验相对路径段({ rawPath: rawSub, allowRoot: true });
  if (segments.length > MAX_SUBPATH_DEPTH) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: `目录层级过深，最大允许 ${String(MAX_SUBPATH_DEPTH)} 层` });
  }
  const joinedRel = segments.join('/');                                         // 归一化正斜杠相对路径
  for (const seg of segments) {
    if (seg !== seg.trim()) {
      throw helpers.createWorkspaceError({ statusCode: 400, message: `非法路径：路径段禁止包含首尾空格（${seg}）` });
    }
    if (pathGuard.是否敏感文件名({ fileName: seg }) || pathGuard.SKIP_DIR_NAMES.has(seg.toLowerCase())) {
      throw helpers.createWorkspaceError({ statusCode: 400, message: `禁止访问受保护或敏感目录：${joinedRel}` });
    }
  }
  let relBase = '.';                                                            // 返回给前端的相对基路径
  if (segments.length > 0) relBase = joinedRel;
  return { segments, relBase };
}

/**
 * 转换文件系统错误为脱敏工作区错误。
 * @param {{ readonly fsErr: unknown, readonly relBase: string }} input 原始异常与脱敏后的相对基路径。
 * @returns {Error & { statusCode: number }} 脱敏工作区业务错误。
 */
function mapFsErrorToWorkspaceError(input) {
  let code = '';                                                                // 底层系统错误码
  if (typeof input.fsErr === 'object' && input.fsErr !== null) {
    /**
     * 反射读取的文件系统异常错误码。
     * @type {unknown}
     */
    const rawCode = Reflect.get(input.fsErr, 'code');
    if (typeof rawCode === 'string') code = rawCode;
  }
  if (code === 'ENAMETOOLONG') {
    return helpers.createWorkspaceError({ statusCode: 400, message: '目录路径过长，超出系统限制' });
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return helpers.createWorkspaceError({ statusCode: 404, message: `目录不存在：${input.relBase}` });
  }
  return helpers.createWorkspaceError({ statusCode: 500, message: `读取工作区目录失败：${input.relBase}` });
}

/**
 * 安全列出工作区内相对文件与目录清单（跳 `.git`/`node_modules`、限深限条、零宿主机绝对路径）。
 * 调用方：由 src/plugins/workspaces/WorkspaceOps.js 的 listWorkspaceFiles 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus, readonly workspaceRootRel: string,
 *   readonly workspaceId: string, readonly subPath?: string,
 * }} params 总线、工作区相对根目录、工作区 ID 与可选子路径。
 * @returns {Promise<import('../../types/Types.ts').WorkspaceFilesResult>} 受控相对文件与目录列表。
 */
export async function listSafeWorkspaceFiles(params) {

  //==========================================================
  //  1. 校验子路径并定位真实工作区目录
  //==========================================================
  const parsedSub = parseAndValidateSubpath({ rawSubPath: params.subPath });
  const realRoot = helpers.resolveWorkspaceDiskDir({
    bus: params.bus, safeId: params.workspaceRootRel, createIfMissing: false,
  });
  if (realRoot === undefined) {
    return { workspaceId: params.workspaceId, path: parsedSub.relBase, entries: [], truncated: false };
  }
  const targetCandidate = path.resolve(realRoot, ...parsedSub.segments);        // 目标子目录候选路径
  const allowRoot = parsedSub.segments.length === 0;                            // 是否允许列举工作区根目录
  if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: targetCandidate, allowRoot })) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: `路径越界拦截：${parsedSub.relBase}` });
  }
  /**
   * 经过 realpath 解析校验后的真实目标目录路径。
   * @type {string}
   */
  let realTarget;
  try {
    realTarget = fs.realpathSync.native(targetCandidate);
  } catch (fsErr) {
    throw mapFsErrorToWorkspaceError({ fsErr, relBase: parsedSub.relBase });
  }
  if (!pathGuard.严格位于目录内({ rootPath: realRoot, targetPath: realTarget, allowRoot })) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: `符号链接逃逸拦截：${parsedSub.relBase}` });
  }

  //==========================================================
  //  2. 读取目录条目并过滤敏感与依赖目录
  //==========================================================
  /**
   * 目标目录下的原始文件与目录条目清单。
   * @type {fs.Dirent[]}
   */
  let dirents;
  try {
    dirents = await fs.promises.readdir(realTarget, { withFileTypes: true });
  } catch (fsErr) {
    throw mapFsErrorToWorkspaceError({ fsErr, relBase: parsedSub.relBase });
  }
  /**
   * 过滤后的受控子目录展示条目列表。
   * @type {import('../../types/Types.ts').WorkspaceFileEntry[]}
   */
  const dirs = [];
  /**
   * 过滤后的受控普通文件展示条目列表。
   * @type {import('../../types/Types.ts').WorkspaceFileEntry[]}
   */
  const files = [];
  for (const entry of dirents) {
    const lowerName = entry.name.toLowerCase();
    if (entry.isSymbolicLink() || lowerName.startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
    if (pathGuard.是否敏感文件名({ fileName: entry.name }) || pathGuard.SKIP_DIR_NAMES.has(lowerName)) continue;
    let entryRel = entry.name;                                                  // 相对工作区根目录路径
    if (!allowRoot) entryRel = `${parsedSub.relBase}/${entry.name}`;
    const itemStat = pathGuard.安全读取链接状态({ targetPath: path.join(realTarget, entry.name) });
    if (itemStat === undefined) continue;
    const updatedAt = Math.round(itemStat.mtimeMs);
    if (itemStat.isDirectory()) {
      dirs.push({ name: entry.name, relPath: entryRel, kind: 'dir', size: 0, updatedAt });
      continue;
    }
    if (itemStat.isFile()) {
      files.push({ name: entry.name, relPath: entryRel, kind: 'file', size: itemStat.size, updatedAt });
    }
  }

  //==========================================================
  //  3. 排序截断并返回相对清单
  //==========================================================
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  const combined = [...dirs, ...files];                                         // 目录优先排序后的完整列表
  return {
    workspaceId: params.workspaceId, path: parsedSub.relBase,
    entries: combined.slice(0, MAX_FILE_ENTRIES), truncated: combined.length > MAX_FILE_ENTRIES,
  };
}
