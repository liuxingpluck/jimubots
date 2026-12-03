// @ts-check
/**
 * 积木 AI 工作区基础路径守卫：防止 `..`/绝对路径/盘符逃逸工作区根目录，并拦截核心密钥文件访问。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Windows 盘符前缀与核心密钥前缀/后缀常量。 */
const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const SECRET_PREFIXES = ['.env', 'id_rsa'];
const SECRET_SUFFIXES = ['.pem', '.key'];

/** 安全读取节点 lstat 元信息。 @param {{ readonly targetPath: string }} input 磁盘路径。 @returns {fs.Stats | undefined} */
export function 安全读取链接状态(input) {
  try { return fs.lstatSync(input.targetPath); } catch { return undefined; }
}

/**
 * 判断路径段或文件名是否命中核心密钥保护（仅拦 `.env*`、`.ssh`、`id_rsa*`/`*.pem`/`*.key`）。
 * @param {{ readonly fileName: string }} input 单段目录或文件名。
 * @returns {boolean} 命中返回 true。
 */
export function 是否敏感文件名(input) {
  const lower = input.fileName.toLowerCase();                                   // 小写归一化文件名
  if (lower === '.ssh') return true;
  if (SECRET_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;

  return SECRET_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * 校验目标路径是否严格位于根目录内部（Windows 忽略大小写）。
 * @param {{ readonly rootPath: string, readonly targetPath: string, readonly allowRoot: boolean }} input 参数。
 * @returns {boolean} 位于允许范围内返回 true。
 */
export function 严格位于目录内(input) {
  let root = input.rootPath;                                                    // 根目录比较基准
  let target = input.targetPath;                                                // 目标比较路径
  if (process.platform === 'win32') { root = root.toLowerCase(); target = target.toLowerCase(); }
  if (target === root) return input.allowRoot;
  let prefix = `${root}${path.sep}`;                                            // 根目录前哨分隔符
  if (root.endsWith(path.sep)) prefix = root;
  return target.startsWith(prefix);
}

/**
 * 校验并切分相对工作区的安全路径段（拦截 `..`、盘符与绝对路径）。
 * @param {{ readonly rawPath: string, readonly allowRoot: boolean }} input 原始相对路径与根目录开关。
 * @returns {string[]} 校验通过的相对路径段数组。
 */
export function 校验相对路径段(input) {
  const raw = input.rawPath;                                                    // 原始输入路径字符串
  if (typeof raw !== 'string' || raw.includes('\0')) throw new Error('非法路径：path 必须为有效字符串');
  if (raw.startsWith('/') || raw.startsWith('\\') || DRIVE_PREFIX_RE.test(raw) || path.isAbsolute(raw)) {
    throw new Error('非法路径：禁止绝对路径或盘符路径');
  }
  if (raw === '' || raw === '.' || raw === './' || raw === '.\\') {
    if (!input.allowRoot) throw new Error('不允许对工作区根目录执行该操作');
    return [];
  }
  /** @type {string[]} */
  const cleanSegments = [];                                                     // 清洗后的相对路径段
  for (const part of raw.split(/[\\/]/u)) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new Error('非法路径：禁止使用 .. 越界访问');
    cleanSegments.push(part);
  }
  if (cleanSegments.length === 0 && !input.allowRoot) throw new Error('不允许对工作区根目录执行该操作');
  return cleanSegments;
}

/**
 * 解析当前会话绑定的工作区根目录真实磁盘路径。
 * @param {{ readonly bus: import('../Bus.ts').Bus, readonly session: import('../Types.ts').SessionInstance }} input 入参。
 * @returns {{ readonly workspaceName: string, readonly realRoot: string }} 工作区名与真实根路径。
 */
export function 解析会话工作区根目录(input) {
  // ==================== 1. 解析并校验工作区目录名 ====================
  let workspaceName = 'default';                                                // 会话默认工作区标识
  const rawWorkspace = input.session.读取扩展数据('workspace');
  if (typeof rawWorkspace === 'string' && rawWorkspace.length > 0) workspaceName = rawWorkspace;
  const wsSegments = 校验相对路径段({ rawPath: workspaceName, allowRoot: false });
  if (wsSegments.length !== 1) throw new Error(`非法工作区名称：${workspaceName}`);
  const safeWsName = wsSegments[0];                                             // 单段安全工作区目录名

  // ==================== 2. 定位并确保工作区根目录存在 ====================
  const workspacesDir = input.bus.callFn({
    from: 'tools', plugin: 'resources', fn: 'getRuntimeDir', args: ['workspaces'], reason: '获取工作区总根目录',
  });
  const realWorkspacesRoot = fs.realpathSync.native(workspacesDir);             // 工作区总根目录真实路径
  const wsCandidate = path.resolve(realWorkspacesRoot, safeWsName);             // 目标工作区候选路径
  if (!严格位于目录内({ rootPath: realWorkspacesRoot, targetPath: wsCandidate, allowRoot: false })) {
    throw new Error(`工作区目录越界：${safeWsName}`);
  }
  fs.mkdirSync(wsCandidate, { recursive: true });
  return { workspaceName: safeWsName, realRoot: fs.realpathSync.native(wsCandidate) };
}

/**
 * 解析并校验工作区内部安全路径：防 `..` 逃逸、防符号链接越界并拦截核心密钥。
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus, readonly session: import('../Types.ts').SessionInstance,
 *   readonly rawPath: string, readonly allowRoot?: boolean, readonly checkSensitive?: boolean,
 * }} input 总线、会话与相对路径入参。
 * @returns {{
 *   readonly workspaceName: string, readonly realRoot: string, readonly resolvedPath: string, readonly relPath: string,
 * }} 校验后的真实工作区路径描述符。
 */
export function 解析工作区安全路径(input) {
  // ==================== 1. 校验相对路径段与核心密钥 ====================
  const ws = 解析会话工作区根目录({ bus: input.bus, session: input.session });
  const segments = 校验相对路径段({ rawPath: input.rawPath, allowRoot: input.allowRoot === true });
  if (segments.length === 0) {
    return { workspaceName: ws.workspaceName, realRoot: ws.realRoot, resolvedPath: ws.realRoot, relPath: '.' };
  }
  const relPath = segments.join('/');                                           // 规范化正斜杠相对路径
  if (input.checkSensitive !== false && segments.some((seg) => 是否敏感文件名({ fileName: seg }))) {
    throw new Error(`禁止读写敏感文件：${relPath}`);
  }

  // ==================== 2. 校验解析路径落在工作区根目录内 ====================
  const resolvedPath = path.resolve(ws.realRoot, ...segments);                  // 拼接后的目标绝对路径
  if (!严格位于目录内({ rootPath: ws.realRoot, targetPath: resolvedPath, allowRoot: false })) {
    throw new Error(`路径越界拦截：${relPath}`);
  }
  if (fs.existsSync(resolvedPath)) {
    const realTarget = fs.realpathSync.native(resolvedPath);                    // 已存在目标的真实磁盘路径
    if (!严格位于目录内({ rootPath: ws.realRoot, targetPath: realTarget, allowRoot: false })) {
      throw new Error(`符号链接逃逸拦截：${relPath}`);
    }
  }
  return { workspaceName: ws.workspaceName, realRoot: ws.realRoot, resolvedPath, relPath };
}
