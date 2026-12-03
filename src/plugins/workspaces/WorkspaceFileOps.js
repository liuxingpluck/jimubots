// @ts-check
/**
 * 积木 AI 多工作区（Workspaces）安全文件清单操作模块：
 * 复用 WorkspaceGuard 五道防线、敏感文件/目录过滤、符号链接与 realpath  containment 校验，
 * 并施加深度（10 层）与条目数（200 项）上限保护（严禁暴露宿主机绝对路径）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as workspaceGuard from '../../utils/WorkspaceGuard.js';
import * as helpers from './WorkspaceHelpers.js';

/** 列出工作区文件允许的最大子路径深度层级。 */
const MAX_SUBPATH_DEPTH = 10;

/** 单次目录列表允许返回的最大条目数上限。 */
const MAX_FILE_ENTRIES = 200;

/** 单次目录遍历的最大扫描条目数上限（防超大目录阻塞事件循环）。 */
const MAX_FILE_SCAN = 1000;

/** 目录列表跳过的大型依赖目录（小写比较）。 */
const SKIP_DIR_NAMES = new Set(['node_modules']);

/** 系统原子写临时文件前缀（小写比较，避免瞬态临时文件混入清单）。 */
const TEMP_FILE_PREFIX = '.tmp-jimu-';

/**
 * 校验相对子路径段安全性、深度上限与敏感过滤（不做 trim 掩盖尾空格）。
 * @param {{ readonly rawSubPath?: string }} input 可选原始相对子路径。
 * @returns {{ readonly segments: readonly string[], readonly relBase: string }} 路径段列表与规范相对路径。
 */
function parseAndValidateSubpathSegments(input) {
  let rawSub = '.';
  if (typeof input.rawSubPath === 'string' && input.rawSubPath.length > 0) {
    rawSub = input.rawSubPath;
  }
  const segments = workspaceGuard.校验相对路径段({ rawPath: rawSub, allowRoot: true });
  if (segments.length > MAX_SUBPATH_DEPTH) {
    throw helpers.createWorkspaceError({
      statusCode: 400,
      message: `目录层级过深，最大允许 ${String(MAX_SUBPATH_DEPTH)} 层`,
    });
  }
  const joinedRel = segments.join('/');
  for (const seg of segments) {
    if (seg !== seg.trim()) {
      throw helpers.createWorkspaceError({
        statusCode: 400,
        message: `非法路径：路径段禁止包含首尾空格（${seg}）`,
      });
    }
    if (workspaceGuard.是否敏感文件名({ fileName: seg }) || SKIP_DIR_NAMES.has(seg.toLowerCase())) {
      throw helpers.createWorkspaceError({
        statusCode: 400,
        message: `禁止访问受保护或敏感目录：${joinedRel}`,
      });
    }
  }
  let relBase = '.';
  if (segments.length > 0) {
    relBase = joinedRel;
  }
  return { segments, relBase };
}

/**
 * 将底层文件系统异常转换为脱敏的受控工作区业务错误（零宿主机绝对路径泄漏）。
 * @param {{ readonly fsErr: unknown, readonly relBase: string }} input 原始文件系统异常与安全相对路径。
 * @returns {Error & { statusCode: number }} 安全业务错误对象。
 */
function mapFsErrorToWorkspaceError(input) {
  let code = '';
  if (typeof input.fsErr === 'object' && input.fsErr !== null) {
    /** @type {unknown} */
    const rawCode = Reflect.get(input.fsErr, 'code');
    if (typeof rawCode === 'string') {
      code = rawCode;
    }
  }
  if (code === 'ENAMETOOLONG') {
    return helpers.createWorkspaceError({ statusCode: 400, message: '目录路径过长，超出系统限制' });
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return helpers.createWorkspaceError({ statusCode: 404, message: `目录不存在：${input.relBase}` });
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return helpers.createWorkspaceError({
      statusCode: 500,
      message: `工作区目录访问权限受限：${input.relBase}`,
    });
  }
  return helpers.createWorkspaceError({
    statusCode: 500,
    message: `读取工作区目录失败：${input.relBase}`,
  });
}

/**
 * 逐段校验工作区子路径安全性并沿 realStep 解析最终真实目录句柄（防路径穿越、敏感目录与符号链接逃逸）。
 * @param {{
 *   readonly realRoot: string,
 *   readonly segments: readonly string[],
 *   readonly relBase: string,
 * }} input 工作区真实根目录、已校验路径段与相对基路径。
 * @returns {{
 *   readonly targetDir: string,
 *   readonly relBase: string,
 *   readonly segments: readonly string[],
 *   readonly preStat: fs.Stats | undefined,
 * }} 目标真实目录与相对路径。
 */
function resolveSafeTargetSubdir(input) {
  let targetDir = input.realRoot;
  for (const seg of input.segments) {
    const nextCandidate = path.resolve(targetDir, seg);
    if (!workspaceGuard.严格位于目录内({ rootPath: input.realRoot, targetPath: nextCandidate, allowRoot: false })) {
      throw helpers.createWorkspaceError({ statusCode: 400, message: `路径越界拦截：${input.relBase}` });
    }
    const segStat = workspaceGuard.安全读取链接状态({ targetPath: nextCandidate });
    if (segStat === undefined) {
      throw helpers.createWorkspaceError({ statusCode: 404, message: `目录不存在：${input.relBase}` });
    }
    if (segStat.isSymbolicLink()) {
      throw helpers.createWorkspaceError({ statusCode: 400, message: `安全拦截：禁止访问符号链接 ${input.relBase}` });
    }
    /** @type {string} */
    let realStep;
    try {
      realStep = fs.realpathSync.native(nextCandidate);
    } catch (fsErr) {
      throw mapFsErrorToWorkspaceError({ fsErr, relBase: input.relBase });
    }
    if (!workspaceGuard.严格位于目录内({ rootPath: input.realRoot, targetPath: realStep, allowRoot: false })) {
      throw helpers.createWorkspaceError({ statusCode: 400, message: `符号链接逃逸拦截：${input.relBase}` });
    }
    targetDir = realStep;
  }

  const targetStat = workspaceGuard.安全读取链接状态({ targetPath: targetDir });
  if (targetStat === undefined) {
    throw helpers.createWorkspaceError({ statusCode: 404, message: `目录不存在：${input.relBase}` });
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw helpers.createWorkspaceError({ statusCode: 400, message: `目标不是有效目录：${input.relBase}` });
  }
  return { targetDir, relBase: input.relBase, segments: input.segments, preStat: targetStat };
}

/**
 * 安全列出工作区内相对文件与目录清单（零宿主机绝对路径、只读无写盘、防 TOCTOU 与大小写绕过）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly workspaceRootRel: string,
 *   readonly workspaceId: string,
 *   readonly subPath?: string,
 * }} params 总线、工作区相对根目录、工作区 ID 与可选相对子路径。
 * @returns {Promise<import('../../Types.ts').WorkspaceFilesResult>} 受控相对文件与目录列表。
 */
export async function listSafeWorkspaceFiles(params) {
  const parsedSub = parseAndValidateSubpathSegments({ rawSubPath: params.subPath });
  const realRoot = helpers.resolveExistingWorkspaceDir({ bus: params.bus, safeId: params.workspaceRootRel });
  if (realRoot === undefined) {
    return {
      workspaceId: params.workspaceId,
      path: parsedSub.relBase,
      entries: [],
      truncated: false,
    };
  }

  const resolved = resolveSafeTargetSubdir({
    realRoot,
    segments: parsedSub.segments,
    relBase: parsedSub.relBase,
  });

  /** @type {import('../../Types.ts').WorkspaceFileEntry[]} */
  const dirs = [];
  /** @type {import('../../Types.ts').WorkspaceFileEntry[]} */
  const files = [];
  /** @type {fs.Dir} */
  let dirHandle;
  try {
    dirHandle = await fs.promises.opendir(resolved.targetDir);
  } catch (fsErr) {
    throw mapFsErrorToWorkspaceError({ fsErr, relBase: resolved.relBase });
  }
  let scanned = 0;
  let scanHitLimit = false;

  try {
    const postStat = workspaceGuard.安全读取链接状态({ targetPath: resolved.targetDir });
    const allowRoot = resolved.segments.length === 0;
    let postReal = '';
    try {
      postReal = fs.realpathSync.native(resolved.targetDir);
    } catch (fsErr) {
      throw mapFsErrorToWorkspaceError({ fsErr, relBase: resolved.relBase });
    }
    const statSwapped =
      resolved.preStat !== undefined
      && postStat !== undefined
      && (postStat.ino !== resolved.preStat.ino || postStat.dev !== resolved.preStat.dev);
    if (
      postStat === undefined
      || postStat.isSymbolicLink()
      || !postStat.isDirectory()
      || statSwapped
      || !workspaceGuard.严格位于目录内({ rootPath: realRoot, targetPath: postReal, allowRoot })
    ) {
      throw helpers.createWorkspaceError({ statusCode: 400, message: `安全拦截：目录状态发生变更 ${resolved.relBase}` });
    }

    for await (const entry of dirHandle) {
      if (scanned >= MAX_FILE_SCAN) {
        scanHitLimit = true;
        break;
      }
      scanned += 1;
      const lowerName = entry.name.toLowerCase();
      if (entry.isSymbolicLink() || lowerName.startsWith(TEMP_FILE_PREFIX)) {
        continue;
      }
      if (workspaceGuard.是否敏感文件名({ fileName: entry.name }) || SKIP_DIR_NAMES.has(lowerName)) {
        continue;
      }
      const entryAbs = path.join(postReal, entry.name);
      const itemStat = workspaceGuard.安全读取链接状态({ targetPath: entryAbs });
      if (itemStat === undefined || itemStat.isSymbolicLink()) {
        continue;
      }
      let realItem = '';
      try {
        realItem = fs.realpathSync.native(entryAbs);
      } catch {
        continue;
      }
      if (!workspaceGuard.严格位于目录内({ rootPath: realRoot, targetPath: realItem, allowRoot: false })) {
        continue;
      }

      let entryRel = entry.name;
      if (resolved.segments.length > 0) {
        entryRel = `${resolved.relBase}/${entry.name}`;
      }
      const updatedAt = Math.round(itemStat.mtimeMs);
      if (itemStat.isDirectory()) {
        dirs.push({ name: entry.name, relPath: entryRel, kind: 'dir', size: 0, updatedAt });
        continue;
      }
      if (itemStat.isFile()) {
        files.push({ name: entry.name, relPath: entryRel, kind: 'file', size: itemStat.size, updatedAt });
      }
    }
  } finally {
    try {
      await dirHandle.close();
    } catch {
      // 忽略目录句柄已关闭异常
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  const combined = [...dirs, ...files];
  const truncated = combined.length > MAX_FILE_ENTRIES || (scanHitLimit && combined.length > 0);
  return {
    workspaceId: params.workspaceId,
    path: resolved.relBase,
    entries: combined.slice(0, MAX_FILE_ENTRIES),
    truncated,
  };
}
