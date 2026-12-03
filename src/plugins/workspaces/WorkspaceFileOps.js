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

/** 目录列表跳过的大型依赖目录与内部临时前缀。 */
const SKIP_DIR_NAMES = new Set(['node_modules']);

/** 系统原子写临时文件前缀（避免瞬态临时文件混入清单）。 */
const TEMP_FILE_PREFIX = '.tmp-jimu-';

/**
 * 逐段校验工作区子路径安全性并解析最终真实目录句柄（防路径穿越、敏感目录与符号链接逃逸）。
 * @param {{ readonly realRoot: string, readonly rawSubPath?: string }} input 工作区真实根目录与可选相对子路径。
 * @returns {{ readonly targetDir: string, readonly relBase: string, readonly segments: readonly string[] }} 目标目录与相对路径。
 */
function resolveSafeTargetSubdir(input) {
  let rawSub = '.';
  if (typeof input.rawSubPath === 'string' && input.rawSubPath.trim().length > 0) {
    rawSub = input.rawSubPath.trim();
  }
  const segments = workspaceGuard.校验相对路径段({ rawPath: rawSub, allowRoot: true });
  if (segments.length > MAX_SUBPATH_DEPTH) {
    throw new Error(`目录层级过深，最大允许 ${String(MAX_SUBPATH_DEPTH)} 层`);
  }
  for (const seg of segments) {
    if (workspaceGuard.是否敏感文件名({ fileName: seg }) || SKIP_DIR_NAMES.has(seg)) {
      throw new Error(`禁止访问受保护或敏感目录：${segments.join('/')}`);
    }
  }

  let targetDir = input.realRoot;
  for (const seg of segments) {
    targetDir = path.resolve(targetDir, seg);
    if (!workspaceGuard.严格位于目录内({ rootPath: input.realRoot, targetPath: targetDir, allowRoot: false })) {
      throw new Error(`路径越界拦截：${segments.join('/')}`);
    }
    const segStat = workspaceGuard.安全读取链接状态({ targetPath: targetDir });
    if (segStat === undefined) {
      throw new Error(`目录不存在：${segments.join('/')}`);
    }
    if (segStat.isSymbolicLink()) {
      throw new Error(`安全拦截：禁止访问符号链接 ${segments.join('/')}`);
    }
    const realStep = fs.realpathSync.native(targetDir);
    if (!workspaceGuard.严格位于目录内({ rootPath: input.realRoot, targetPath: realStep, allowRoot: false })) {
      throw new Error(`符号链接逃逸拦截：${segments.join('/')}`);
    }
  }

  let relBase = '.';
  if (segments.length > 0) {
    relBase = segments.join('/');
  }
  const targetStat = workspaceGuard.安全读取链接状态({ targetPath: targetDir });
  if (targetStat === undefined || !targetStat.isDirectory()) {
    throw new Error(`目标不是有效目录：${relBase}`);
  }
  return { targetDir, relBase, segments };
}

/**
 * 安全列出工作区内相对文件与目录清单（零宿主机绝对路径、过滤敏感文件名与符号链接）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly workspaceRootRel: string,
 *   readonly workspaceId: string,
 *   readonly subPath?: string,
 * }} params 总线、工作区相对根目录、工作区 ID 与可选相对子路径。
 * @returns {Promise<import('../../Types.ts').WorkspaceFilesResult>} 受控相对文件与目录列表。
 */
export async function listSafeWorkspaceFiles(params) {
  const realRoot = helpers.ensureWorkspaceDiskDir({ bus: params.bus, safeId: params.workspaceRootRel });
  const resolved = resolveSafeTargetSubdir({ realRoot, rawSubPath: params.subPath });

  /** @type {import('../../Types.ts').WorkspaceFileEntry[]} */
  const dirs = [];
  /** @type {import('../../Types.ts').WorkspaceFileEntry[]} */
  const files = [];
  const dirHandle = await fs.promises.opendir(resolved.targetDir);
  let scanned = 0;
  let truncated = false;

  try {
    for await (const entry of dirHandle) {
      if (scanned >= MAX_FILE_SCAN) {
        truncated = true;
        break;
      }
      scanned += 1;
      if (entry.isSymbolicLink() || entry.name.startsWith(TEMP_FILE_PREFIX)) {
        continue;
      }
      if (workspaceGuard.是否敏感文件名({ fileName: entry.name }) || SKIP_DIR_NAMES.has(entry.name)) {
        continue;
      }
      const entryAbs = path.join(resolved.targetDir, entry.name);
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
  if (combined.length > MAX_FILE_ENTRIES) {
    truncated = true;
  }
  return {
    workspaceId: params.workspaceId,
    path: resolved.relBase,
    entries: combined.slice(0, MAX_FILE_ENTRIES),
    truncated,
  };
}
