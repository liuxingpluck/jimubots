/**
 * SEC-03 工作区文件检索路径边界核验与防目录穿越/符号链接逃逸模块。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as errors from './Errors.ts';

/**
 * 校验候选路径并经 realpath 核验其真实物理位置严格位于工作区根之内。
 * @param workspaceRoot 授权工作区根目录。
 * @param candidatePath 待检索的相对路径。
 * @returns 经 realpath 核验后的安全真实路径。
 */
export function resolveSafeWorkspacePath(workspaceRoot: string, candidatePath: string): string {
  //G 入口静态拦截：空路径、空字节、盘符、单/双反斜杠、UNC、绝对路径、.. 目录穿越段一律拒绝。
  if (candidatePath.length === 0 || candidatePath.includes('\0')) {
    throw new errors.SecurityError('SEC-03', 400, '文件路径不能为空或包含非法空字节');
  }
  const hasDriveOrSlash =
    /^[A-Za-z]:/u.test(candidatePath) || candidatePath.startsWith('\\') || candidatePath.startsWith('/');
  if (hasDriveOrSlash || path.isAbsolute(candidatePath)) {
    throw new errors.SecurityError('SEC-03', 403, `禁止传入绝对路径、反斜杠根路径或盘符：${candidatePath}`);
  }
  const segments = candidatePath.split(/[\\/]/u);
  if (segments.includes('..')) {
    throw new errors.SecurityError('SEC-03', 403, `禁止路径穿越段 \`..\`：${candidatePath}`);
  }

  const realRoot = fs.realpathSync(workspaceRoot);
  const resolved = path.resolve(realRoot, candidatePath);
  if (!fs.existsSync(resolved)) {
    throw new errors.SecurityError('SEC-03', 404, `目标路径不存在：${candidatePath}`);
  }

  //G 真实物理路径逐条 realpath 核验，防止工作区内符号链接指向仓外敏感文件（兼容根目录 `/` 前缀）。
  const realTarget = fs.realpathSync(resolved);
  let rootPrefix = realRoot + path.sep;
  if (realRoot.endsWith(path.sep)) {
    rootPrefix = realRoot;
  }
  const inside = realTarget === realRoot || realTarget.startsWith(rootPrefix);
  if (!inside) {
    throw new errors.SecurityError('SEC-03', 403, `符号链接或真实路径越出工作区边界：${candidatePath}`);
  }
  return realTarget;
}

/**
 * 对只读文件检索命中结果逐条执行工作区边界核验，越界项静默跳过不报错泄露结构。
 * @param workspaceRoot 工作区根目录。
 * @param candidates 命中相对路径列表。
 * @returns 仅保留严格位于工作区内的安全真实路径。
 */
export function filterSafeSearchHits(workspaceRoot: string, candidates: readonly string[]): string[] {
  const safeHits: string[] = [];
  for (const item of candidates) {
    try {
      const verified = resolveSafeWorkspacePath(workspaceRoot, item);
      safeHits.push(verified);
    } catch {
      //G 越界或逃逸条目直接跳过，不向外暴露宿主机目录结构。
    }
  }
  return safeHits;
}
