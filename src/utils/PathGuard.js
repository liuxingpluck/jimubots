// @ts-check
/**
 * 积木 AI 通用纯路径安全守卫（归属 src/utils/，零总线与零插件耦合）：
 * 1. 核心职责：提供 lstat 安全读取、核心密钥文件名识别、根目录边界判定与相对路径段防穿越校验；
 * 2. 复用范围：供 plugins/builtin-tools（内建文件工具）与 plugins/workspaces（多工作区安全目录/文件清单）共享；
 * 3. 核心导出：安全读取链接状态 / 是否敏感文件名 / 严格位于目录内 / 校验相对路径段。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Windows 盘符前缀匹配正则（如 C:、D:）。 */
const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;

/** 禁止访问的核心密钥文件名前缀列表。 */
const SECRET_PREFIXES = ['.env', 'id_rsa'];

/** 禁止访问的核心密钥文件名后缀列表。 */
const SECRET_SUFFIXES = ['.pem', '.key'];

/** 合法工作区安全单段标识正则（仅允许 1~48 位字母、数字、下划线与短横线，全仓唯一真源）。 */
export const SAFE_WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/u;

/** Windows 保留设备名拦截正则（全仓唯一真源）。 */
export const RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;

/** 原子写盘临时文件命名前缀（列举与检索时统一跳过）。 */
export const TEMP_FILE_PREFIX = '.tmp-jimu-';

/** 遍历工作区文件树时默认跳过的敏感与依赖目录小写集合。 */
export const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);

/**
 * 安全读取磁盘节点的 lstat 元信息（不跟随符号链接，节点不存在或无权限时返回 undefined）。
 * 调用方：由 plugins/builtin-tools/FileToolOps.js、plugins/workspaces/WorkspaceHelpers.js 与 WorkspaceFileOps.js 调用。
 * 建议英文：safeLstat
 * @param {{ readonly targetPath: string }} input 目标磁盘路径。
 * @returns {fs.Stats | undefined} 文件系统 Stats 对象或 undefined。
 */
export function 安全读取链接状态(input) {
  try {
    return fs.lstatSync(input.targetPath);
  } catch {
    return undefined;
  }
}

/**
 * 判断路径段或文件名是否命中核心密钥保护规则（拦截 `.env*`、`.ssh`、`id_rsa*`、`*.pem`、`*.key`）。
 * 调用方：由 plugins/builtin-tools 与 plugins/workspaces 的路径校验及目录遍历过滤调用。
 * 建议英文：isSensitiveFileName
 * @param {{ readonly fileName: string }} input 单段目录或文件名。
 * @returns {boolean} 命中敏感密钥保护规则返回 true。
 */
export function 是否敏感文件名(input) {
  const lower = input.fileName.toLowerCase();                                  // 小写归一化文件名
  if (lower === '.ssh') return true;
  if (SECRET_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;

  return SECRET_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * 校验目标磁盘路径是否严格位于指定根目录内部（Windows 平台自动按大小写不敏感比较）。
 * 调用方：由 plugins/builtin-tools 与 plugins/workspaces 的目录逃逸与符号链接复核调用。
 * 建议英文：isStrictlyWithinDir
 * @param {{
 *   readonly rootPath: string,
 *   readonly targetPath: string,
 *   readonly allowRoot: boolean,
 * }} input 基准根目录路径、待校验目标路径及是否允许等于根目录。
 * @returns {boolean} 落在允许目录范围内返回 true。
 */
export function 严格位于目录内(input) {
  let root = input.rootPath;                                                   // 根目录比较基准
  let target = input.targetPath;                                               // 目标比较路径
  if (process.platform === 'win32') {
    root = root.toLowerCase();
    target = target.toLowerCase();
  }
  if (target === root) return input.allowRoot;

  let prefix = `${root}${path.sep}`;                                           // 带尾部路径分隔符的根目录前缀
  if (root.endsWith(path.sep)) {
    prefix = root;
  }
  return target.startsWith(prefix);
}

/**
 * 校验并切分相对工作区的安全路径段（拦截空字节、`..` 穿越、绝对路径与 Windows 盘符路径）。
 * 调用方：由 plugins/builtin-tools/SessionPathGuard.js 与 plugins/workspaces/WorkspaceFileOps.js 调用。
 * 建议英文：validateRelativeSegments
 * @param {{ readonly rawPath: string, readonly allowRoot: boolean }} input 原始相对路径与根目录放行开关。
 * @returns {string[]} 校验并清洗后的相对路径段数组。
 */
export function 校验相对路径段(input) {
  const raw = input.rawPath;                                                   // 原始输入路径字符串
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new Error('非法路径：path 必须为有效字符串');
  }
  if (raw.startsWith('/') || raw.startsWith('\\') || DRIVE_PREFIX_RE.test(raw) || path.isAbsolute(raw)) {
    throw new Error('非法路径：禁止绝对路径或盘符路径');
  }
  if (raw === '' || raw === '.' || raw === './' || raw === '.\\') {
    if (!input.allowRoot) {
      throw new Error('不允许对工作区根目录执行该操作');
    }
    return [];
  }

  /** 清洗后的安全相对路径段数组 @type {string[]} */
  const cleanSegments = [];
  for (const part of raw.split(/[\\/]/u)) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      throw new Error('非法路径：禁止使用 .. 越界访问');
    }
    cleanSegments.push(part);
  }
  if (cleanSegments.length === 0 && !input.allowRoot) {
    throw new Error('不允许对工作区根目录执行该操作');
  }
  return cleanSegments;
}
