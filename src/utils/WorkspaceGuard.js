// @ts-check
/**
 * 积木 AI 工作区路径安全守卫：
 * 1. 仅从 session.读取扩展数据('workspace') 与 resources.getRuntimeDir('workspaces') 解析工作区根目录；
 * 2. 拦截 ..、盘符、UNC、设备路径前缀、NUL、NTFS ADS、尾点/尾空格、保留设备名、8.3 短名、符号链接逃逸；
 * 3. 通过 realpathSync.native 复核实际磁盘路径仍在工作区内部，并严禁读写/删除可执行配置目录与敏感密钥文件。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * 判断字符串是否包含 NUL 或 ASCII 控制字符（< 0x20）。
 * @param {{ readonly text: string }} input 待检文本对象。
 * @returns {boolean} 包含控制字符返回 true。
 */
function 包含控制字符(input) {
  for (let idx = 0; idx < input.text.length; idx += 1) {
    if (input.text.charCodeAt(idx) < 32) return true;
  }
  return false;
}

/** Windows 保留设备名正则（含附加扩展名形式）。 */
const RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;

/** Windows 8.3 短文件名特征正则（如 CONFIG~1.YAM / PROGRA~1）。 */
const SHORT_NAME_83_RE = /~\d+(?:\.[^./\\]*)?$/u;

/** 盘符前缀匹配正则。 */
const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;

/**
 * 安全读取单路径节点的 lstat 元信息（不会跟随损坏的符号链接，无异常抛出）。
 * @param {{ readonly targetPath: string }} input 目标磁盘绝对路径。
 * @returns {fs.Stats | undefined} 文件状态或 undefined。
 */
export function 安全读取链接状态(input) {
  try {
    return fs.lstatSync(input.targetPath);
  } catch {
    return undefined;
  }
}

/** 禁止读写、删除与检索的宿主机可执行配置目录名及敏感精确文件名（小写）。 */
const 敏感精确名集合 = new Set([
  '.git',
  '.vscode',
  '.idea',
  '.husky',
  '.hg',
  '.svn',
  '.devcontainer',
  '.github',
  '.claude',
  '.cursor',
  '.agent',
  '.agents',
  '.codex',
  '.gitlab-ci.yml',
  '.pre-commit-config.yaml',
  '.ssh',
  '.aws',
  '.kube',
  '.docker',
  '.gnupg',
  '.git-credentials',
  '.gitmodules',
  '.gitattributes',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.pgpass',
  'package.json',
  'bunfig.toml',
  'credentials.json',
  'secrets.json',
  'service-account.json',
]);

/** 禁止读写、删除与检索的敏感文件名前缀（小写）。 */
const 敏感前缀列表 = ['.env', 'config.yaml', 'config.yml', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'];

/** 禁止读写、删除与检索的敏感文件扩展名后缀（小写）。 */
const 敏感后缀列表 = ['.pem', '.key', '.pfx', '.p12', '.jks', '.keystore', '.ppk', '.kdbx', '.code-workspace'];

/**
 * 判断路径段或文件名是否命中可执行配置目录或敏感凭据/密钥规则（大小写不敏感）。
 * 建议英文：isSensitiveFileName
 * @param {{ readonly fileName: string }} input 单段目录或文件名。
 * @returns {boolean} 命中敏感或受保护配置规则返回 true。
 */
export function 是否敏感文件名(input) {
  const lower = input.fileName.toLowerCase();
  if (敏感精确名集合.has(lower)) return true;

  for (const prefix of 敏感前缀列表) {
    if (lower.startsWith(prefix)) return true;
  }
  for (const suffix of 敏感后缀列表) {
    if (lower.endsWith(suffix)) return true;
  }
  return false;
}

/**
 * 校验目标路径是否严格位于指定根目录内部（Windows 下忽略大小写比较）。
 * 建议英文：isStrictlyInsideRoot
 * @param {{
 *   readonly rootPath: string,
 *   readonly targetPath: string,
 *   readonly allowRoot: boolean,
 * }} input 根目录、目标路径与是否允许等于根目录。
 * @returns {boolean} 位于允许范围内返回 true。
 */
export function 严格位于目录内(input) {
  let root = input.rootPath;
  let target = input.targetPath;
  if (process.platform === 'win32') {
    root = root.toLowerCase();
    target = target.toLowerCase();
  }
  if (target === root) return input.allowRoot;

  let prefix = `${root}${path.sep}`;
  if (root.endsWith(path.sep)) {
    prefix = root;
  }
  return target.startsWith(prefix);
}

/**
 * 校验单个路径段是否满足跨平台安全规则（拦截尾点/尾空格、保留设备名与 8.3 短名）。
 * @param {{ readonly segment: string }} input 待校验路径段。
 */
function 校验单路径段安全(input) {
  const seg = input.segment;
  if (seg === '..') throw new Error('非法路径：禁止使用 .. 越界访问');
  if (seg.endsWith('.') || seg.endsWith(' ')) throw new Error(`非法路径：禁止尾点或尾空格（${seg}）`);
  if (RESERVED_DEVICE_RE.test(seg)) throw new Error(`非法路径：禁止访问系统保留设备名（${seg}）`);
  if (SHORT_NAME_83_RE.test(seg)) throw new Error(`非法路径：禁止使用 8.3 短文件名（${seg}）`);
}

/**
 * 校验并切分相对工作区的安全路径段（彻底拦截绝对路径、盘符、UNC、ADS 与控制字符）。
 * 建议英文：validateRelativeSegments
 * @param {{ readonly rawPath: string, readonly allowRoot: boolean }} input 原始相对路径与根目录放行标志。
 * @returns {string[]} 校验通过的相对路径段数组（根目录为空数组）。
 */
export function 校验相对路径段(input) {
  const raw = input.rawPath;
  if (typeof raw !== 'string') throw new Error('非法路径：path 必须为字符串');
  if (包含控制字符({ text: raw })) throw new Error('非法路径：禁止包含 NUL 或控制字符');
  if (raw.includes(':')) throw new Error('非法路径：禁止包含盘符或 NTFS 数据流冒号');
  if (raw.startsWith('\\\\') || raw.startsWith('//') || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new Error('非法路径：禁止绝对路径或 UNC 网络路径');
  }
  if (DRIVE_PREFIX_RE.test(raw) || path.isAbsolute(raw)) throw new Error('非法路径：禁止盘符或系统绝对路径');
  if (raw === '' || raw === '.' || raw === './' || raw === '.\\') {
    if (!input.allowRoot) throw new Error('不允许对工作区根目录执行该操作');
    return [];
  }

  const parts = raw.split(/[\\/]/u);
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  /** @type {string[]} */
  const cleanSegments = [];
  for (const part of parts) {
    if (part === '') throw new Error('非法路径：禁止包含连续斜杠空路径段');
    if (part === '.') continue;
    校验单路径段安全({ segment: part });
    cleanSegments.push(part);
  }
  if (cleanSegments.length === 0 && !input.allowRoot) throw new Error('不允许对工作区根目录执行该操作');
  return cleanSegments;
}

/**
 * 校验当前会话必须处于默认主人域（scopeKey 必须为空，严禁非空访客隔离域读写主人共享工作区）。
 * 建议英文：assertOwnerWorkspaceScope
 * @param {{ readonly session: import('../Types.ts').SessionInstance }} input 当前会话实例。
 */
export function 校验主人隔离域(input) {
  const rawScope = input.session.读取扩展数据('scopeKey');
  if (rawScope === undefined || rawScope === null || rawScope === '') return;

  if (typeof rawScope !== 'string') {
    throw new Error('会话隔离域字段类型非法，禁止访问工作区');
  }
  throw new Error('访客隔离域（非空 scopeKey）禁止访问或读写主人共享工作区，请联系主人处理');
}

/**
 * 解析当前会话绑定的工作区根目录真实磁盘路径（绝不信任模型参数切换工作区）。
 * 建议英文：resolveSessionWorkspaceRoot
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly session: import('../Types.ts').SessionInstance,
 * }} input 总线门面与当前会话实例。
 * @returns {{ readonly workspaceName: string, readonly realRoot: string }} 合法工作区名与真实根路径。
 */
export function 解析会话工作区根目录(input) {
  校验主人隔离域({ session: input.session });
  let workspaceName = 'default';
  const rawWorkspace = input.session.读取扩展数据('workspace');
  if (typeof rawWorkspace === 'string' && rawWorkspace.length > 0) {
    workspaceName = rawWorkspace;
  }
  const wsSegments = 校验相对路径段({ rawPath: workspaceName, allowRoot: false });
  if (wsSegments.length !== 1) {
    throw new Error(`非法工作区名称：${workspaceName}`);
  }
  const safeWsName = wsSegments[0];
  const workspacesDir = input.bus.callFn({
    from: 'tools',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['workspaces'],
    reason: '获取并确保工作区总根目录存在',
  });
  const realWorkspacesRoot = fs.realpathSync.native(workspacesDir);
  const wsCandidate = path.resolve(realWorkspacesRoot, safeWsName);
  if (!严格位于目录内({ rootPath: realWorkspacesRoot, targetPath: wsCandidate, allowRoot: false })) {
    throw new Error(`工作区目录越界：${safeWsName}`);
  }

  const existingStat = 安全读取链接状态({ targetPath: wsCandidate });
  if (existingStat !== undefined) {
    if (existingStat.isSymbolicLink()) {
      throw new Error(`非法工作区目录：禁止符号链接 ${safeWsName}`);
    }
    if (!existingStat.isDirectory()) {
      throw new Error(`工作区路径不是目录：${safeWsName}`);
    }
  }
  if (existingStat === undefined) {
    fs.mkdirSync(wsCandidate, { recursive: true });
  }
  const realRoot = fs.realpathSync.native(wsCandidate);
  if (!严格位于目录内({ rootPath: realWorkspacesRoot, targetPath: realRoot, allowRoot: false })) {
    throw new Error(`工作区目录逃逸拦截：${safeWsName}`);
  }
  return { workspaceName: safeWsName, realRoot };
}

/**
 * 综合解析并复核工作区内部安全路径：防穿越、防符号链接逃逸并拒绝敏感文件访问。
 * 建议英文：resolveSafeWorkspacePath
 * @param {{
 *   readonly bus: import('../Bus.ts').Bus,
 *   readonly session: import('../Types.ts').SessionInstance,
 *   readonly rawPath: string,
 *   readonly allowRoot?: boolean,
 *   readonly checkSensitive?: boolean,
 * }} input 总线、会话、相对路径及根目录/敏感文件校验开关。
 * @returns {{
 *   readonly workspaceName: string,
 *   readonly realRoot: string,
 *   readonly resolvedPath: string,
 *   readonly relPath: string,
 * }} 校验后的真实工作区路径描述符。
 */
export function 解析工作区安全路径(input) {
  校验主人隔离域({ session: input.session });
  const ws = 解析会话工作区根目录({ bus: input.bus, session: input.session });
  const allowRoot = input.allowRoot === true;
  const segments = 校验相对路径段({ rawPath: input.rawPath, allowRoot });
  if (segments.length === 0) {
    return {
      workspaceName: ws.workspaceName,
      realRoot: ws.realRoot,
      resolvedPath: ws.realRoot,
      relPath: '.',
    };
  }

  const relPath = segments.join('/');
  if (input.checkSensitive !== false) {
    for (const seg of segments) {
      if (是否敏感文件名({ fileName: seg })) {
        throw new Error(`禁止读写敏感文件：${relPath}`);
      }
    }
  }

  let current = ws.realRoot;
  for (const seg of segments) {
    current = path.resolve(current, seg);
    if (!严格位于目录内({ rootPath: ws.realRoot, targetPath: current, allowRoot: false })) {
      throw new Error(`路径越界拦截：${relPath}`);
    }
    const stat = 安全读取链接状态({ targetPath: current });
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) {
        throw new Error(`安全拦截：禁止访问符号链接 ${relPath}`);
      }
      const realCurrent = fs.realpathSync.native(current);
      if (!严格位于目录内({ rootPath: ws.realRoot, targetPath: realCurrent, allowRoot: false })) {
        throw new Error(`符号链接逃逸拦截：${relPath}`);
      }
    }
  }

  return {
    workspaceName: ws.workspaceName,
    realRoot: ws.realRoot,
    resolvedPath: current,
    relPath,
  };
}
