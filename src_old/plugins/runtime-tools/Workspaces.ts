/**
 * 工作区权限、登记与安全解析核心模块（Cordis Service: workspaces，归属 runtime-tools 插件）：
 * 从 config.yaml 动态登记工作区根目录，所有路径解析强制经 SEC-03 realpath 边界核验。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as stringDecoder from 'node:string_decoder';
import * as cordis from 'cordis';
import type { FastifyRequest } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import type { Tools } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';

declare module 'cordis' {
  interface Context {
    workspaces: WorkspacesService;  /** 安全工作区登记与路径解析服务 */
  }
}

/** 单个已登记工作区的摘要信息。 */
export interface WorkspaceInfo {
  readonly name: string;    /** 工作区唯一名称 */
  readonly root: string;    /** 经 realpath 归一化的真实目录根路径 */
}

/** 工作区目录条目类型枚举。 */
export type WorkspaceTreeEntryKind = 'dir' | 'file';

/** 工作区只读目录树条目。 */
export interface WorkspaceTreeEntry {
  readonly name: string;                      /** 条目名称 */
  readonly path: string;                      /** 相对工作区根目录的 POSIX 路径 */
  readonly kind: WorkspaceTreeEntryKind;      /** 条目类型（dir 目录 / file 文件） */
  readonly size: number;                      /** 文件字节大小（目录固定为 0） */
  readonly updatedAt: number;                 /** 最近修改毫秒时间戳 */
}

/** 工作区目录浏览入参（单对象入参 `#783`）。 */
export interface WorkspaceTreeInput {
  readonly workspace: string;    /** 目标工作区名称 */
  readonly path?: string;        /** 可选相对目录路径（缺省为根目录） */
}

/** 工作区目录浏览返回结果。 */
export interface WorkspaceTreeResult {
  readonly workspace: string;                         /** 工作区名称 */
  readonly path: string;                              /** 归一化后的目录相对路径 */
  readonly entries: readonly WorkspaceTreeEntry[];    /** 经 SEC-03 核验的安全条目列表 */
}

/** 工作区只读文件预览入参（单对象入参 `#783`）。 */
export interface WorkspaceFileInput {
  readonly workspace: string;    /** 目标工作区名称 */
  readonly path: string;         /** 必填相对文件路径 */
}

/** 工作区只读文件预览返回结果。 */
export interface WorkspaceFileResult {
  readonly workspace: string;     /** 工作区名称 */
  readonly path: string;          /** 归一化后的文件相对路径 */
  readonly size: number;          /** 磁盘文件总字节数 */
  readonly truncated: boolean;    /** 是否因超过 64KB 预览上限而截断 */
  readonly binary: boolean;       /** 是否检测到空字节 `\0` 判定为二进制文件 */
  readonly content: string;       /** 安全截断并经 SEC-02 脱敏后的预览文本 */
}

/** mountWorkspaces 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountWorkspacesInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/** 默认工作区对外登记名称。 */
export const DEFAULT_WORKSPACE_NAME = 'default';

/** 默认工作区在数据目录下的相对子目录名。 */
const DEFAULT_WORKSPACE_SUBDIR = 'workspace';

/** 动态自主创建工作区的统一沙箱父目录名（位于 `<dataDir>/workspaces/` 下）。 */
const DYNAMIC_WORKSPACES_SUBDIR = 'workspaces';

/** 持久化动态工作区登记文件名（位于 `<dataDir>/workspaces.json`）。 */
const DYNAMIC_WORKSPACES_FILE = 'workspaces.json';

/** `createWorkspace` 单对象入参（遵循 `#783` 规范）。 */
export interface CreateWorkspaceInput {
  readonly name: string;    /** 新工作区唯一安全标识名（字母/数字/下划线/短横线） */
}

/** REST 新增或绑定工作区入参（遵循 `#783` 单对象入参规范）。 */
export interface RegisterWorkspaceInput {
  readonly name: string;                 /** 新工作区唯一安全标识名 */
  readonly path?: string;                /** 可选本机目录路径（省略则在沙箱内新建空白目录） */
  readonly createIfMissing?: boolean;    /** 目录不存在时是否允许自动创建（默认 false） */
}

/** REST 移除工作区登记入参（遵循 `#783` 单对象入参规范）。 */
export interface UnregisterWorkspaceInput {
  readonly name: string;    /** 待解绑登记的工作区名称 */
}

/** REST 移除工作区登记返回结果。 */
export interface UnregisterWorkspaceResult {
  readonly ok: boolean;              /** 解绑请求成功标记 */
  readonly removed: boolean;         /** 是否成功从登记表移除 */
  readonly deletedFiles: boolean;    /** 是否删除了磁盘文件（安全保证恒为 false） */
  readonly name: string;             /** 已解绑的工作区名称 */
  readonly root: string;             /** 解绑前对应的真实物理根目录 */
}

/** 工作区只读目录接口单次返回条目数上限（防超大目录耗尽内存）。 */
const MAX_WORKSPACE_TREE_ENTRIES = 500;

/** 工作区只读文件预览接口读取上限（64KB）。 */
const MAX_FILE_PREVIEW_BYTES = 64 * 1024;

/** 适合启用完整 ENV/YAML/INI 键值脱敏的配置文件与文本文件扩展名匹配器。 */
const CONFIG_OR_TEXT_EXT_RE = /\.(?:json|ya?ml|env|ini|toml|conf|cfg|properties|txt|log)$/iu;

/** 常见 PEM 私钥块匹配器（SEC-02 兜底防泄漏）。 */
const PEM_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;

/** JSON 属性字符串值匹配器（兼容多行与单行压缩 JSON）。 */
const JSON_STRING_FIELD_RE = /("([^"\\]+)"\s*:\s*)"([^"\\]*(?:\\.[^"\\]*)*)"/gu;

/** JSON 属性数值匹配器（SEC-02 覆盖数字型 token/secret）。 */
const JSON_NUMBER_FIELD_RE = /("([^"\\]+)"\s*:\s*)(-?\d+(?:\.\d+)?)/gu;

/** ENV / INI / TOML 赋值行匹配器。 */
const ENV_ASSIGN_LINE_RE = /^(\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*)(.+?)\s*$/u;

/** YAML 键值行匹配器。 */
const YAML_KV_LINE_RE = /^(\s*(?:-\s+)?['"]?([A-Za-z_][A-Za-z0-9_.-]*)['"]?\s*:\s*)(.+?)\s*$/u;

/** 不应当在预览中被脱敏的 YAML 结构占位符与类型字面量集合。 */
const NON_SECRET_VALUE_TOKENS = new Set([
  'null',         /** YAML 空值 */
  '~',            /** YAML 波浪空值 */
  'true',         /** 布尔真 */
  'false',        /** 布尔假 */
  '|',            /** YAML 多行字面块标记 */
  '>',            /** YAML 多行折叠块标记 */
  '{',            /** 内联对象起点 */
  '[',            /** 内联数组起点 */
  '***',          /** 已脱敏掩码 */
  '""',           /** 空双引号串 */
  "''",           /** 空单引号串 */
  'string',       /** TS 类型注解占位 */
  'number',       /** TS 类型注解占位 */
  'boolean',      /** TS 类型注解占位 */
  'unknown',      /** TS 类型注解占位 */
  'void',         /** TS 类型注解占位 */
  'undefined',    /** JS 未定义字面量 */
]);

/**
 * 校验物理路径是否严格落于工作区 realpath 根目录之内（SEC-03 二次边界核验）。
 * @param workspaceRoot 工作区真实根目录。
 * @param realTargetPath 经 realpath 归一化的目标路径。
 * @returns 严格位于工作区内返回 true。
 */
function isInsideRealWorkspace(workspaceRoot: string, realTargetPath: string): boolean {
  const realRoot = fs.realpathSync(workspaceRoot);
  let rootPrefix = realRoot + path.sep;
  if (realRoot.endsWith(path.sep)) {
    rootPrefix = realRoot;
  }
  return realTargetPath === realRoot || realTargetPath.startsWith(rootPrefix);
}

/**
 * 将工作区内真实物理路径转换为正斜杠相对路径（根目录返回 `.`）。
 * @param workspaceRoot 工作区真实根目录。
 * @param realTargetPath 已核验的真实物理路径。
 * @returns POSIX 风格相对路径。
 */
function toWorkspaceRelativePath(workspaceRoot: string, realTargetPath: string): string {
  const relPath = path.relative(workspaceRoot, realTargetPath).split(path.sep).join('/');
  if (relPath.length === 0) return '.';

  return relPath;
}

/**
 * 校验并提取 HTTP 路由参数中的工作区名称（SEC-03 防路径分隔符与 `..` 注入）。
 * @param rawName 原始路由参数值。
 * @returns 安全的工作区名称。
 */
function getValidatedWorkspaceParam(rawName: unknown): string {
  if (typeof rawName !== 'string') {
    throw new security.SecurityError('SEC-03', 400, '工作区名称必须为字符串');
  }
  const trimmedName = rawName.trim();
  if (trimmedName.includes('..') || trimmedName.includes('/') || trimmedName.includes('\\')) {
    throw new security.SecurityError('SEC-03', 403, `非法工作区名：${rawName}`);
  }
  if (!checks.SAFE_WORKSPACE_NAME.test(trimmedName)) {
    throw new security.SecurityError('SEC-03', 400, `非法工作区名：${rawName}`);
  }
  return trimmedName;
}

/**
 * 判断字段名在只读文件预览场景是否属于敏感凭证键（排除 max_tokens / maxTokens 等模型配额参数）。
 * @param key 字段键名。
 * @returns 需要掩码返回 true。
 */
function isSensitivePreviewKey(key: string): boolean {
  const cleanKey = key.trim();
  if (/^max[_-]?tokens?$/iu.test(cleanKey)) return false;

  return security.isSensitiveKeyName(cleanKey);
}

/**
 * 判断相对文件路径是否属于配置、环境变量或纯文本类文件。
 * @param relPath 工作区内相对文件路径。
 * @returns 命中配置/文本文件特征返回 true。
 */
function isConfigOrTextFile(relPath: string): boolean {
  const baseName = path.posix.basename(relPath).toLowerCase();
  if (baseName.startsWith('.env') || baseName === '.npmrc' || baseName === '.pypirc') return true;

  return CONFIG_OR_TEXT_EXT_RE.test(baseName);
}

/**
 * 对单行配置赋值右侧值执行 SEC-02 掩码（保留引号外壳，空值与占位符原样放行）。
 * @param rawValue 赋值右侧原始文本。
 * @returns 掩码后文本，若无需掩码返回 undefined。
 */
function maskSensitiveValueLiteral(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0 || NON_SECRET_VALUE_TOKENS.has(trimmed.toLowerCase())) return undefined;
  if (trimmed.endsWith(';') || trimmed.endsWith('{') || trimmed.endsWith('(')) return undefined;

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0 || inner === '***') return undefined;

    return '"***"';
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0 || inner === '***') return undefined;

    return "'***'";
  }
  return '***';
}

/**
 * 对只读文件预览文本中的敏感字段与私钥块执行 SEC-02 脱敏掩码。
 * @param input 待脱敏预览文本与相对文件路径（单对象入参 `#783`）。
 * @returns 脱敏后的安全预览文本。
 */
function maskPreviewFileContent(input: {
  readonly content: string;     /** 原始 UTF-8 预览文本 */
  readonly filePath: string;    /** 工作区内相对文件路径 */
}): string {
  //G 1. 全局拦截 PEM 格式私钥块，防止私钥明文随文件预览外泄。
  let masked = input.content.replace(PEM_PRIVATE_KEY_BLOCK_RE, '[REDACTED_PRIVATE_KEY]');

  //G 2. 对 JSON 属性形式敏感键（含 password_scrypt / password_sha256 / api_key / token）执行脱敏。
  masked = masked.replace(JSON_STRING_FIELD_RE, (fullMatch, prefix: string, key: string, rawVal: string) => {
    if (!isSensitivePreviewKey(key) || rawVal.length === 0 || rawVal === '***') return fullMatch;

    return `${prefix}"***"`;
  });
  masked = masked.replace(JSON_NUMBER_FIELD_RE, (fullMatch, prefix: string, key: string) => {
    if (!isSensitivePreviewKey(key)) return fullMatch;

    return `${prefix}"***"`;
  });

  //G 3. 对配置/环境变量/文本文件按行检查 ENV 赋值与 YAML 键值敏感字段。
  const allowPlainKvMask = isConfigOrTextFile(input.filePath);
  const lines = masked.split('\n');
  const outLines: string[] = [];
  for (const rawLine of lines) {
    let lineBody = rawLine;
    let lineEnding = '';
    if (rawLine.endsWith('\r')) {
      lineBody = rawLine.slice(0, -1);
      lineEnding = '\r';
    }
    const envMatch = ENV_ASSIGN_LINE_RE.exec(lineBody);
    if (allowPlainKvMask && envMatch !== null && isSensitivePreviewKey(envMatch[2])) {
      const replacement = maskSensitiveValueLiteral(envMatch[3]);
      if (replacement !== undefined) {
        outLines.push(`${envMatch[1]}${replacement}${lineEnding}`);
        continue;
      }
    }

    const yamlMatch = YAML_KV_LINE_RE.exec(lineBody);
    if (yamlMatch !== null && isSensitivePreviewKey(yamlMatch[2])) {
      const rhs = yamlMatch[3].trim();
      const isQuoted = (rhs.startsWith('"') && rhs.endsWith('"')) || (rhs.startsWith("'") && rhs.endsWith("'"));
      if (allowPlainKvMask || isQuoted) {
        const replacement = maskSensitiveValueLiteral(rhs);
        if (replacement !== undefined) {
          outLines.push(`${yamlMatch[1]}${replacement}${lineEnding}`);
          continue;
        }
      }
    }
    outLines.push(rawLine);
  }
  return outLines.join('\n');
}

/**
 * 解析配置中声明的工作区根路径：相对路径基于数据目录解析且禁止 `..`，绝对路径须经外部配置显式提供。
 * @param dataRoot 数据根目录。
 * @param configuredPath 配置中给出的工作区路径。
 * @returns 规范化并确保存在的真实物理目录路径。
 */
function resolveWorkspaceRoot(dataRoot: string, configuredPath: string): string {
  const trimmed = configuredPath.trim();
  //G SEC-03：工作区根路径禁止空串或含空字节 \0。
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, '工作区根路径不能为空或包含空字节');
  }

  //M 相对工作区基于数据根目录解析；绝对/盘符路径必须由受信任配置显式声明。
  let resolved = trimmed;
  if (!checks.isAbsoluteOrDrivePath(trimmed)) {
    const segments = trimmed.split(/[\\/]/u);
    //G 相对工作区路径禁止包含 .. 目录穿越段。
    if (segments.includes('..')) {
      throw new security.SecurityError('SEC-03', 403, `相对工作区路径禁止包含 \`..\`：${trimmed}`);
    }
    resolved = path.resolve(dataRoot, trimmed);
  }

  //M 递归建目录并取 realpath 归一化，消除软链接对后续边界校验的干扰。
  fs.mkdirSync(resolved, { recursive: true });
  return fs.realpathSync(resolved);
}

/**
 * 校验候选工作区目录路径并可选自动创建，返回经 realpath 归一化的真实目录路径（SEC-03）。
 * @param input 数据根目录、原始路径与不存在时是否自动创建标志（单对象入参 `#783`）。
 * @returns 归一化后的真实物理目录路径。
 */
function resolveManagedDirectoryPath(input: {
  readonly dataRoot: string;            /** 运行时数据根目录 */
  readonly rawPath: string;             /** 用户或配置传入的工作区目录路径 */
  readonly createIfMissing: boolean;    /** 目标目录不存在时是否自动创建 */
}): string {
  const trimmed = input.rawPath.trim();
  //G SEC-03：工作区根路径禁止空串、空字节、盘符相对路径（C:foo）、单反斜杠模糊路径或 `..` 目录穿越段。
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, '工作区路径不能为空或包含空字节');
  }

  const isDriveRel = /^[A-Za-z]:(?![\\/])/u.test(trimmed);
  const isSingleBackslash = trimmed.startsWith('\\') && !trimmed.startsWith('\\\\');
  if (isDriveRel || isSingleBackslash) {
    throw new security.SecurityError('SEC-03', 400, `非法盘符相对路径或单反斜杠路径：${trimmed}`);
  }

  const segments = trimmed.split(/[\\/]/u);
  if (segments.includes('..')) {
    throw new security.SecurityError('SEC-03', 403, `工作区路径禁止包含 \`..\` 目录穿越段：${trimmed}`);
  }

  let resolved = trimmed;
  if (!checks.isAbsoluteOrDrivePath(trimmed)) {
    resolved = path.resolve(input.dataRoot, trimmed);
  }
  if (checks.isAbsoluteOrDrivePath(trimmed)) {
    resolved = path.resolve(trimmed);
  }

  if (!fs.existsSync(resolved)) {
    if (!input.createIfMissing) {
      throw new security.SecurityError('SEC-03', 400, `目标目录不存在：${trimmed}`);
    }
    fs.mkdirSync(resolved, { recursive: true });
  }

  const realTarget = fs.realpathSync(resolved);
  const targetStats = fs.statSync(realTarget);
  if (!targetStats.isDirectory()) {
    throw new security.SecurityError('SEC-03', 400, `目标路径不是有效文件夹：${trimmed}`);
  }
  return realTarget;
}

/**
 * 工作区管理服务：维护授权工作区映射表并强制通过 SEC-03 解析和过滤文件路径。
 */
export class WorkspacesService extends cordis.Service {
  private readonly roots = new Map<string, string>();                /** 工作区名称 → realpath 物理根目录 */
  private readonly dynamicEntries = new Map<string, string>();       /** 动态登记工作区 → 绑定路径（空串表沙箱新建） */
  private readonly removedConfiguredNames = new Set<string>();       /** 已解绑的静态配置工作区名称集合 */
  private readonly dynamicStorePath: string;                         /** 动态工作区持久化 JSON 文件路径 */
  private toolsRegistered = false;                                   /** 是否已向 ctx.tools 注册工作区自主管理工具 */

  /**
   * 初始化安全工作区管理服务：从配置与持久化清单加载授权目录，监听 config/reloaded 自动同步。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'workspaces');
    this.dynamicStorePath = path.join(ctx.resources.root, DYNAMIC_WORKSPACES_FILE);
    this.loadDynamicWorkspaces();
    this.syncFromConfig();
    this.registerWorkspaceTools();
    //M 配置安全重读后自动同步最新工作区登记表。
    ctx.on('config/reloaded', () => {
      this.syncFromConfig();
    });
    //M 全部内置插件就绪后再兜底补挂一次工具（兼容单独挂载 workspaces 时 tools 顺序）。
    ctx.on('ready', () => {
      this.registerWorkspaceTools();
    });
    //M HTTP 服务监听前挂接 SEC-01 + SEC-03 保护的工作区浏览与管理路由。
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
  }

  /**
   * 依据当前 Resources 配置快照与持久化动态工作区清单原子重建登记表（避免中途报错清空旧表）。
   */
  syncFromConfig(): void {
    //M 先在临时 Map 完成全部目录解析与校验，成功后再原子替换旧表，防中途报错清空旧工作区。
    const nextRoots = new Map<string, string>();
    const defaultDir = this.ctx.resources.getRuntimeDir(DEFAULT_WORKSPACE_SUBDIR);
    nextRoots.set(DEFAULT_WORKSPACE_NAME, fs.realpathSync(defaultDir));

    const configured = this.ctx.resources.config.workspaces;
    for (const [wsName, wsPath] of Object.entries(configured)) {
      const cleanName = wsName.trim();
      //G SEC-03：仅放行安全工作区标识名。
      if (!checks.SAFE_WORKSPACE_NAME.test(cleanName)) {
        throw new security.SecurityError('SEC-03', 400, `非法工作区名：${wsName}`);
      }
      if (cleanName === DEFAULT_WORKSPACE_NAME || this.removedConfiguredNames.has(cleanName)) {
        continue;
      }
      nextRoots.set(cleanName, resolveWorkspaceRoot(this.ctx.resources.root, wsPath));
    }

    //M 合并动态创建或通过管理接口绑定的持久化工作区。
    const dynamicBaseDir = this.ctx.resources.getRuntimeDir(DYNAMIC_WORKSPACES_SUBDIR);
    const dynamicBaseReal = fs.realpathSync(dynamicBaseDir);
    for (const [dynName, dynPath] of this.dynamicEntries.entries()) {
      if (nextRoots.has(dynName) || dynName === DEFAULT_WORKSPACE_NAME || !checks.SAFE_WORKSPACE_NAME.test(dynName)) {
        continue;
      }

      if (dynPath.length === 0) {
        const candidateDir = path.join(dynamicBaseReal, dynName);
        fs.mkdirSync(candidateDir, { recursive: true });
        const candidateReal = fs.realpathSync(candidateDir);
        if (isInsideRealWorkspace(dynamicBaseReal, candidateReal)) {
          nextRoots.set(dynName, candidateReal);
        }
        continue;
      }

      try {
        const resolvedBoundDir = resolveManagedDirectoryPath({
          dataRoot: this.ctx.resources.root,
          rawPath: dynPath,
          createIfMissing: false,
        });
        nextRoots.set(dynName, resolvedBoundDir);
      } catch {
        //G 外部绑定目录若已被手动移除，启动同步时跳过该项，避免阻断整个服务启动。
      }
    }

    this.roots.clear();
    for (const [key, root] of nextRoots.entries()) {
      this.roots.set(key, root);
    }
  }

  /**
   * 在 `<dataDir>/workspaces/<name>` 沙箱内自主创建并持久化一个新工作区（SEC-03 严防目录穿越）。
   * @param input 包含安全工作区标识名的单对象入参。
   * @returns 新建或已存在的工作区摘要对象。
   */
  createWorkspace(input: CreateWorkspaceInput): WorkspaceInfo {
    const cleanName = input.name.trim();
    if (!checks.SAFE_WORKSPACE_NAME.test(cleanName)) {
      throw new security.SecurityError('SEC-03', 400, `非法工作区名（仅允许字母/数字/下划线/短横线）：${input.name}`);
    }

    const existing = this.roots.get(cleanName);
    if (existing !== undefined) return { name: cleanName, root: existing };

    const dynamicBaseDir = this.ctx.resources.getRuntimeDir(DYNAMIC_WORKSPACES_SUBDIR);
    const dynamicBaseReal = fs.realpathSync(dynamicBaseDir);
    const targetDir = path.join(dynamicBaseReal, cleanName);
    fs.mkdirSync(targetDir, { recursive: true });
    const targetReal = fs.realpathSync(targetDir);
    if (!isInsideRealWorkspace(dynamicBaseReal, targetReal)) {
      throw new security.SecurityError('SEC-03', 403, `工作区目录越出沙箱边界：${cleanName}`);
    }

    this.dynamicEntries.set(cleanName, '');
    this.removedConfiguredNames.delete(cleanName);
    this.roots.set(cleanName, targetReal);
    this.persistDynamicWorkspaces();
    return { name: cleanName, root: targetReal };
  }

  /**
   * 通过管理接口新建沙箱工作区或绑定本机目录，并持久化写回 `<dataDir>/workspaces.json`（SEC-03）。
   * @param input 工作区名、可选本机路径与不存在时自动创建标志（单对象入参 `#783`）。
   * @returns 注册生效后的工作区摘要对象。
   */
  registerManagedWorkspace(input: RegisterWorkspaceInput): WorkspaceInfo {
    const cleanName = getValidatedWorkspaceParam(input.name);
    if (cleanName === DEFAULT_WORKSPACE_NAME) {
      throw new security.SecurityError('SEC-03', 400, '默认工作区 default 为保留名称，不可覆写或重复创建');
    }
    if (this.roots.has(cleanName)) {
      throw new security.SecurityError('SEC-03', 409, `工作区名称已存在：${cleanName}`);
    }

    const rawPath = (input.path ?? '').trim();
    if (rawPath.length === 0) {
      const dynamicBaseDir = this.ctx.resources.getRuntimeDir(DYNAMIC_WORKSPACES_SUBDIR);
      const dynamicBaseReal = fs.realpathSync(dynamicBaseDir);
      const targetDir = path.join(dynamicBaseReal, cleanName);
      fs.mkdirSync(targetDir, { recursive: true });
      const targetReal = fs.realpathSync(targetDir);
      if (!isInsideRealWorkspace(dynamicBaseReal, targetReal)) {
        throw new security.SecurityError('SEC-03', 403, `工作区目录越出沙箱边界：${cleanName}`);
      }

      this.dynamicEntries.set(cleanName, '');
      if (Object.hasOwn(this.ctx.resources.config.workspaces, cleanName)) {
        this.removedConfiguredNames.add(cleanName);
      }
      if (!Object.hasOwn(this.ctx.resources.config.workspaces, cleanName)) {
        this.removedConfiguredNames.delete(cleanName);
      }
      this.roots.set(cleanName, targetReal);
      this.persistDynamicWorkspaces();
      return { name: cleanName, root: targetReal };
    }

    const boundReal = resolveManagedDirectoryPath({
      dataRoot: this.ctx.resources.root,
      rawPath,
      createIfMissing: input.createIfMissing === true,
    });
    this.dynamicEntries.set(cleanName, boundReal);
    if (Object.hasOwn(this.ctx.resources.config.workspaces, cleanName)) {
      this.removedConfiguredNames.add(cleanName);
    }
    if (!Object.hasOwn(this.ctx.resources.config.workspaces, cleanName)) {
      this.removedConfiguredNames.delete(cleanName);
    }
    this.roots.set(cleanName, boundReal);
    this.persistDynamicWorkspaces();
    return { name: cleanName, root: boundReal };
  }

  /**
   * 仅解绑工作区登记并持久化写回注册表，绝不删除磁盘上的任何原目录或文件（保护 default 不可移除）。
   * @param input 包含工作区名称的单对象入参（`#783`）。
   * @returns 解绑结果摘要（`deletedFiles` 恒为 `false`）。
   */
  unregisterWorkspace(input: UnregisterWorkspaceInput): UnregisterWorkspaceResult {
    const cleanName = getValidatedWorkspaceParam(input.name);
    if (cleanName === DEFAULT_WORKSPACE_NAME) {
      throw new security.SecurityError('SEC-03', 400, '默认工作区 default 受保护，不可移除登记');
    }

    const existingRoot = this.roots.get(cleanName);
    if (existingRoot === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${cleanName}`);
    }

    this.roots.delete(cleanName);
    this.dynamicEntries.delete(cleanName);
    if (Object.hasOwn(this.ctx.resources.config.workspaces, cleanName)) {
      this.removedConfiguredNames.add(cleanName);
    }
    this.persistDynamicWorkspaces();

    return {
      ok: true,
      removed: true,
      deletedFiles: false,
      name: cleanName,
      root: existingRoot,
    };
  }

  /**
   * 从 `<dataDir>/workspaces.json` 恢复已持久化的动态工作区注册表（兼容旧版纯名称数组与新版对象格式）。
   */
  private loadDynamicWorkspaces(): void {
    if (!fs.existsSync(this.dynamicStorePath)) return;

    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.dynamicStorePath, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === 'string') {
            const cleanName = entry.trim();
            if (cleanName !== DEFAULT_WORKSPACE_NAME && checks.SAFE_WORKSPACE_NAME.test(cleanName)) {
              this.dynamicEntries.set(cleanName, '');
            }
          }
        }
        return;
      }

      if (!checks.isRecord(parsed)) return;

      if (checks.isRecord(parsed.entries)) {
        for (const [rawKey, rawVal] of Object.entries(parsed.entries)) {
          const cleanName = rawKey.trim();
          if (
            checks.RESERVED_PROTO_KEYS.has(cleanName)
            || cleanName === DEFAULT_WORKSPACE_NAME
            || !checks.SAFE_WORKSPACE_NAME.test(cleanName)
          ) {
            continue;
          }
          if (typeof rawVal !== 'string' || rawVal.includes('\0')) {
            continue;
          }
          const segments = rawVal.split(/[\\/]/u);
          if (segments.includes('..')) {
            continue;
          }
          this.dynamicEntries.set(cleanName, rawVal.trim());
        }
      }

      if (Array.isArray(parsed.removed)) {
        for (const rawRemoved of parsed.removed) {
          if (typeof rawRemoved === 'string') {
            const cleanRemoved = rawRemoved.trim();
            if (cleanRemoved !== DEFAULT_WORKSPACE_NAME && checks.SAFE_WORKSPACE_NAME.test(cleanRemoved)) {
              this.removedConfiguredNames.add(cleanRemoved);
            }
          }
        }
      }
    } catch {
      //G 持久化文件损坏时降级为空集合，不阻断服务启动。
    }
  }

  /**
   * 原子持久化动态工作区映射与解绑清单至 `<dataDir>/workspaces.json`（临时文件 + rename）。
   */
  private persistDynamicWorkspaces(): void {
    const suffix = `${String(process.pid)}_${String(Date.now())}_${crypto.randomBytes(4).toString('hex')}`;
    const tmpPath = `${this.dynamicStorePath}.tmp.${suffix}`;
    const sortedEntries: Record<string, string> = {};
    for (const wsKey of Array.from(this.dynamicEntries.keys()).sort()) {
      const boundVal = this.dynamicEntries.get(wsKey);
      if (boundVal !== undefined) {
        sortedEntries[wsKey] = boundVal;
      }
    }
    const payload = JSON.stringify(
      {
        version: 1,
        entries: sortedEntries,
        removed: Array.from(this.removedConfiguredNames).sort(),
      },
      null,
      2,
    );
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.dynamicStorePath);
    } catch {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    }
  }

  /**
   * 向 `ctx.tools` 注册 `list_workspaces` 与 `create_workspace` 工具，允许机器人查看与自主创建工作区。
   */
  private registerWorkspaceTools(): void {
    if (this.toolsRegistered) return;

    const toolsSvc: Tools | undefined = this.ctx.get('tools');
    if (toolsSvc === undefined) return;

    this.toolsRegistered = true;
    toolsSvc.register({
      name: 'list_workspaces',
      description: '列出当前 JimuBots 已登记的全部可用工作区名称与目录路径。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      sessionKinds: ['front', 'work', 'background'],
      run: () => {
        return JSON.stringify({ ok: true, workspaces: this.listWorkspaces() });
      },
    });
    toolsSvc.register({
      name: 'create_workspace',
      description: '在安全沙箱内自主创建并持久化登记一个新工作区，并自动将其绑定为当前会话活跃工作区。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '工作区名称（字母、数字、下划线或短横线）' } },
        required: ['name'],
        additionalProperties: false,
      },
      requiredParams: ['name'],
      sessionKinds: ['front', 'work', 'background'],
      run: async (args, session) => {
        let rawName = '';
        if (typeof args.name === 'string') {
          rawName = args.name;
        }
        const created = this.createWorkspace({ name: rawName });
        session.setMeta('workspace', created.name);
        const botsService = this.ctx.get('bots');
        if (botsService !== undefined) {
          await botsService.bindSessionWorkspace({
            sessionId: session.row.id,
            workspace: created.name,
          });
        }
        return JSON.stringify({
          ok: true,
          workspace: created,
          activeWorkspace: created.name,
          hint:
            '已绑定该工作区，后续文件工具（read_file/write_file/list_dir/search_files）只需传工作区内相对路径'
            + '（如 "index.html"、"src/app.ts"），切勿传绝对路径或盘符。',
        });
      },
    });
    toolsSvc.register({
      name: 'use_workspace',
      description: '自由切换并绑定当前会话后续默认操作的目标工作区（同步落库 bot_sessions.workspace）。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '已登记的工作区名称（如 default 或新建工作区名）' } },
        required: ['name'],
        additionalProperties: false,
      },
      requiredParams: ['name'],
      sessionKinds: ['front', 'work', 'background'],
      run: async (args, session) => {
        let rawName = '';
        if (typeof args.name === 'string') {
          rawName = args.name.trim();
        }
        const target = this.getWorkspace(rawName);
        if (target === undefined) {
          throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${rawName}`);
        }
        session.setMeta('workspace', target.name);
        const botsService = this.ctx.get('bots');
        if (botsService !== undefined) {
          await botsService.bindSessionWorkspace({
            sessionId: session.row.id,
            workspace: target.name,
          });
        }
        return JSON.stringify({
          ok: true,
          activeWorkspace: target.name,
          root: target.root,
          hint:
            '已绑定该工作区，文件工具只需传工作区内相对路径（如 "index.html"、"src/app.ts"），切勿传绝对路径或盘符。',
        });
      },
    });
  }

  /**
   * 登记单个授权工作区目录。
   * @param wsName 工作区名称。
   * @param rootPath 工作区根目录路径（相对路径按数据目录解析）。
   * @returns 经 realpath 归一化的真实目录路径。
   */
  registerWorkspace(wsName: string, rootPath: string): string {
    const cleanName = wsName.trim();
    //G 校验工作区名称合法性后再落盘建目录。
    if (!checks.SAFE_WORKSPACE_NAME.test(cleanName)) {
      throw new security.SecurityError('SEC-03', 400, `非法工作区名：${wsName}`);
    }

    const realRoot = resolveWorkspaceRoot(this.ctx.resources.root, rootPath);
    this.roots.set(cleanName, realRoot);
    return realRoot;
  }

  /**
   * 按名称查询工作区信息（省略名称时返回默认工作区）。
   * @param wsName 工作区名称。
   * @returns 工作区摘要或 undefined。
   */
  getWorkspace(wsName?: string): WorkspaceInfo | undefined {
    //M 缺省工作区名统一回落到 default。
    const key = (wsName ?? DEFAULT_WORKSPACE_NAME).trim();
    const root = this.roots.get(key);
    if (root === undefined) return undefined;

    return { name: key, root };
  }

  /**
   * 列出全部已登记的授权工作区。
   * @returns 工作区摘要数组。
   */
  listWorkspaces(): WorkspaceInfo[] {
    const list: WorkspaceInfo[] = [];
    for (const [wsName, root] of this.roots.entries()) {
      list.push({ name: wsName, root });
    }
    return list;
  }

  /**
   * 校验并解析工作区内的候选相对路径（强制走 SEC-03 防 ..、盘符、绝对路径与符号链接逃逸）。
   * @param wsName 工作区名称。
   * @param candidatePath 候选相对路径。
   * @returns 经 realpath 核验的真实物理路径。
   */
  resolvePath(wsName: string, candidatePath: string): string {
    const info = this.getWorkspace(wsName);
    //G 未登记的工作区直接拒访，防止未授权路径解析。
    if (info === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${wsName}`);
    }
    return security.resolveSafeWorkspacePath(info.root, candidatePath);
  }

  /**
   * 批量过滤只读文件检索命中结果，静默丢弃所有越界或符号链接逃逸项（SEC-03）。
   * @param wsName 工作区名称。
   * @param candidates 候选相对路径列表。
   * @returns 仅包含安全落于工作区内的真实路径列表。
   */
  filterHits(wsName: string, candidates: readonly string[]): string[] {
    const info = this.getWorkspace(wsName);
    //G 仅对已登记工作区放行结果过滤，越界命中项由底层静默丢弃。
    if (info === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${wsName}`);
    }
    return security.filterSafeSearchHits(info.root, candidates);
  }

  /**
   * 列出指定授权工作区内安全目录条目（强制 SEC-03 realpath 核验，目录排前、文件排后、按名排序，上限 500 条）。
   * @param input 工作区名与可选目录相对路径（单对象入参 `#783`）。
   * @returns 归一化目录路径与安全条目清单。
   */
  listWorkspaceTree(input: WorkspaceTreeInput): WorkspaceTreeResult {
    const cleanWorkspace = getValidatedWorkspaceParam(input.workspace);
    const workspaceInfo = this.getWorkspace(cleanWorkspace);
    if (workspaceInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${cleanWorkspace}`);
    }

    let candidatePath = '.';
    if (input.path !== undefined) {
      const trimmedPath = input.path.trim();
      if (trimmedPath.length > 0) {
        candidatePath = trimmedPath;
      }
    }

    //G 强制经 resolveSafeWorkspacePath + realpath 核验目标目录严格位于工作区内。
    const resolvedDir = security.resolveSafeWorkspacePath(workspaceInfo.root, candidatePath);
    const realDirPath = fs.realpathSync(resolvedDir);
    if (!isInsideRealWorkspace(workspaceInfo.root, realDirPath)) {
      throw new security.SecurityError('SEC-03', 403, `目标目录越出工作区边界：${candidatePath}`);
    }

    const dirStats = fs.statSync(realDirPath);
    if (!dirStats.isDirectory()) {
      throw new security.SecurityError('SEC-03', 400, `目标路径不是目录：${candidatePath}`);
    }

    const dirRelPrefix = toWorkspaceRelativePath(workspaceInfo.root, realDirPath);
    const rawDirEntries = fs.readdirSync(realDirPath, { withFileTypes: true });
    const verifiedEntries: WorkspaceTreeEntry[] = [];

    for (const dirEntry of rawDirEntries) {
      let entryRel = dirEntry.name;
      if (dirRelPrefix !== '.') {
        entryRel = `${dirRelPrefix}/${dirEntry.name}`;
      }

      //G SEC-03：对每个目录子项（含符号链接）逐条 realpath 核验，越界或悬空一律静默跳过。
      let realEntryPath: string;
      try {
        const checkedPath = security.resolveSafeWorkspacePath(workspaceInfo.root, entryRel);
        realEntryPath = fs.realpathSync(checkedPath);
        if (!isInsideRealWorkspace(workspaceInfo.root, realEntryPath)) {
          continue;
        }
      } catch {
        continue;
      }

      let entryStats: fs.Stats;
      try {
        entryStats = fs.statSync(realEntryPath);
      } catch {
        continue;
      }

      let kind: WorkspaceTreeEntryKind | undefined;
      let entrySize = 0;
      if (entryStats.isDirectory()) {
        kind = 'dir';
        entrySize = 0;
      }
      if (entryStats.isFile()) {
        kind = 'file';
        entrySize = entryStats.size;
      }
      if (kind === undefined) {
        continue;
      }

      verifiedEntries.push({
        name: dirEntry.name,                          /** 目录条目名称 */
        path: entryRel,                               /** 工作区内 POSIX 相对路径 */
        kind,                                         /** 条目类型（dir / file） */
        size: entrySize,                              /** 文件字节大小（目录为 0） */
        updatedAt: Math.floor(entryStats.mtimeMs),    /** 最近修改毫秒时间戳 */
      });
    }

    //M 目录排前、文件排后、同类按名称排序，并严格按 500 条上限截断。
    verifiedEntries.sort((left, right) => {
      if (left.kind !== right.kind) {
        if (left.kind === 'dir') return -1;

        return 1;
      }
      return left.name.localeCompare(right.name);
    });

    return {
      workspace: workspaceInfo.name,                                     /** 工作区名称 */
      path: dirRelPrefix,                                                /** 归一化目录相对路径 */
      entries: verifiedEntries.slice(0, MAX_WORKSPACE_TREE_ENTRIES),     /** 安全条目清单（上限 500 条） */
    };
  }

  /**
   * 只读预览授权工作区内文本文件（前 64KB、检测 `\0` 识别二进制、经 SEC-03 核验与 SEC-02 脱敏）。
   * @param input 工作区名与必填文件相对路径（单对象入参 `#783`）。
   * @returns 文件元数据、二进制标识、截断标识与脱敏文本内容。
   */
  readWorkspaceFilePreview(input: WorkspaceFileInput): WorkspaceFileResult {
    const cleanWorkspace = getValidatedWorkspaceParam(input.workspace);
    const workspaceInfo = this.getWorkspace(cleanWorkspace);
    if (workspaceInfo === undefined) {
      throw new security.SecurityError('SEC-03', 404, `未登记的工作区：${cleanWorkspace}`);
    }

    const candidatePath = input.path.trim();
    //G 强制经 resolveSafeWorkspacePath + realpath 拦截 ..、盘符、绝对路径与符号链接逃逸。
    const resolvedFile = security.resolveSafeWorkspacePath(workspaceInfo.root, candidatePath);
    const realFilePath = fs.realpathSync(resolvedFile);
    if (!isInsideRealWorkspace(workspaceInfo.root, realFilePath)) {
      throw new security.SecurityError('SEC-03', 403, `文件路径越出工作区边界：${candidatePath}`);
    }

    const fileStats = fs.statSync(realFilePath);
    if (!fileStats.isFile()) {
      throw new security.SecurityError('SEC-03', 400, `目标路径不是普通文件：${candidatePath}`);
    }

    const normalizedRelPath = toWorkspaceRelativePath(workspaceInfo.root, realFilePath);
    const bytesToRead = Math.min(fileStats.size, MAX_FILE_PREVIEW_BYTES);
    const previewAlloc = Buffer.alloc(bytesToRead);
    let totalRead = 0;

    if (bytesToRead > 0) {
      const fd = fs.openSync(realFilePath, 'r');
      try {
        while (totalRead < bytesToRead) {
          const readCount = fs.readSync(fd, previewAlloc, totalRead, bytesToRead - totalRead, totalRead);
          if (readCount <= 0) {
            break;
          }
          totalRead += readCount;
        }
      } finally {
        fs.closeSync(fd);
      }
    }

    const previewBuffer = previewAlloc.subarray(0, totalRead);
    //G 检测到 \0 空字节立即判定为二进制文件，不返回不可读乱码。
    if (previewBuffer.includes(0)) {
      return {
        workspace: workspaceInfo.name,    /** 工作区名称 */
        path: normalizedRelPath,          /** 归一化文件相对路径 */
        size: fileStats.size,             /** 磁盘文件总字节数 */
        truncated: false,                 /** 二进制预览不输出文本 */
        binary: true,                     /** 二进制文件标志 */
        content: '',                      /** 二进制文件返回空文本 */
      };
    }

    const truncated = fileStats.size > MAX_FILE_PREVIEW_BYTES;
    let rawContent = previewBuffer.toString('utf8');
    if (truncated) {
      //M 截断于 64KB 时用 StringDecoder 丢弃末尾半个多字节 UTF-8 字符，避免乱码替换符。
      const utf8Decoder = new stringDecoder.StringDecoder('utf8');
      rawContent = utf8Decoder.write(previewBuffer);
    }

    const safeContent = maskPreviewFileContent({
      content: rawContent,            /** 解码后的原始预览文本 */
      filePath: normalizedRelPath,    /** 归一化文件相对路径 */
    });
    return {
      workspace: workspaceInfo.name,    /** 工作区名称 */
      path: normalizedRelPath,          /** 归一化文件相对路径 */
      size: fileStats.size,             /** 磁盘文件总字节数 */
      truncated,                        /** 是否已截断至 64KB */
      binary: false,                    /** 文本文件标志 */
      content: safeContent,             /** 经 SEC-02 脱敏后的安全文本 */
    };
  }

  /**
   * 从 Fastify 请求对象读取可选字符串查询参数 `path`（若传入数组或非字符串则由 SEC-03 拒绝）。
   * @param req Fastify HTTP 请求对象。
   * @returns 原始查询路径字符串或 undefined。
   */
  private readQueryPath(req: FastifyRequest): string | undefined {
    if (!checks.isRecord(req.query) || req.query.path === undefined) return undefined;

    if (typeof req.query.path !== 'string') {
      throw new security.SecurityError('SEC-03', 400, '查询参数 path 必须为字符串');
    }
    return req.query.path;
  }

  /**
   * 注册受 `SEC-01` + `SEC-03` 保护的只读工作区浏览 HTTP 路由到 Fastify 5 服务。
   * @param server JimuHttpServer 实例。
   */
  private registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 1. GET /api/workspaces：仅返回已授权配置工作区（{ name, root }），不泄露敏感配置。
    app.get('/api/workspaces', async (req) => {
      security.requireVerified(server.getRequestAuth(req));
      const workspaces = this.listWorkspaces().map((item) => ({
        name: item.name,    /** 已登记工作区名称 */
        root: item.root,    /** 经 realpath 归一化的授权根目录 */
      }));
      return {
        ok: true,      /** 查询成功标志 */
        workspaces,    /** 授权工作区列表 */
      };
    });

    //M 2. GET /api/workspaces/:name/tree：浏览工作区安全目录列表（SEC-01 + SEC-03）。
    app.get<{ Params: { name: string } }>('/api/workspaces/:name/tree', async (req) => {
      security.requireVerified(server.getRequestAuth(req));
      const queryPath = this.readQueryPath(req);
      const treeResult = this.listWorkspaceTree({
        workspace: req.params.name,    /** 路由工作区名称 */
        path: queryPath,               /** 可选相对目录路径 */
      });
      return {
        ok: true,                           /** 查询成功标志 */
        workspace: treeResult.workspace,    /** 工作区名称 */
        path: treeResult.path,              /** 归一化目录相对路径 */
        entries: treeResult.entries,        /** 安全目录条目列表 */
      };
    });

    //M 3. GET /api/workspaces/:name/file：只读预览工作区文本文件前 64KB（SEC-01 + SEC-03 + SEC-02）。
    app.get<{ Params: { name: string } }>('/api/workspaces/:name/file', async (req) => {
      security.requireVerified(server.getRequestAuth(req));
      const queryPath = this.readQueryPath(req);
      if (queryPath === undefined) {
        throw new security.SecurityError('SEC-03', 400, '缺少必填查询参数 path');
      }
      const previewResult = this.readWorkspaceFilePreview({
        workspace: req.params.name,    /** 路由工作区名称 */
        path: queryPath,               /** 必填文件相对路径 */
      });
      return {
        ok: true,                              /** 查询成功标志 */
        workspace: previewResult.workspace,    /** 工作区名称 */
        path: previewResult.path,              /** 归一化文件相对路径 */
        size: previewResult.size,              /** 磁盘文件总字节数 */
        truncated: previewResult.truncated,    /** 是否触发 64KB 安全截断 */
        binary: previewResult.binary,          /** 是否判定为二进制文件 */
        content: previewResult.content,        /** 脱敏后的预览文本内容 */
      };
    });

    //M 4. POST /api/workspaces：新建沙箱项目工作区或绑定本机目录（强制 SEC-01 requireBossAdmin + SEC-03）。
    app.post('/api/workspaces', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      if (!checks.isRecord(req.body)) {
        throw new security.SecurityError('SEC-03', 400, '请求体必须为 JSON 对象');
      }
      if (typeof req.body.name !== 'string') {
        throw new security.SecurityError('SEC-03', 400, '工作区名称 name 必须为非空字符串');
      }

      let boundPath: string | undefined;
      if (req.body.path !== undefined && req.body.path !== null) {
        if (typeof req.body.path !== 'string') {
          throw new security.SecurityError('SEC-03', 400, '工作区路径 path 必须为字符串');
        }
        boundPath = req.body.path;
      }

      let createIfMissing = false;
      if (req.body.createIfMissing !== undefined && req.body.createIfMissing !== null) {
        if (typeof req.body.createIfMissing !== 'boolean') {
          throw new security.SecurityError('SEC-03', 400, '参数 createIfMissing 必须为布尔值');
        }
        createIfMissing = req.body.createIfMissing;
      }

      const created = this.registerManagedWorkspace({
        name: req.body.name,
        path: boundPath,
        createIfMissing,
      });
      await reply.code(201).send({
        ok: true,              /** 创建或绑定工作区成功标志 */
        workspace: created,    /** 注册生效的工作区摘要（name 与 realpath root） */
      });
    });

    //M 5. DELETE /api/workspaces/:name：解绑工作区登记（强制 SEC-01 requireBossAdmin，绝不删除磁盘原文件）。
    app.delete<{ Params: { name: string } }>('/api/workspaces/:name', async (req) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      return this.unregisterWorkspace({ name: req.params.name });
    });
  }
}

/**
 * 幂等挂载 workspaces 安全工作区管理服务（已挂载时直接返回，防止与 runtime-tools 混配时重复注册路由）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountWorkspaces(input: MountWorkspacesInput): void {
  if (input.ctx.get('workspaces') !== undefined) return;

  new WorkspacesService(input.ctx);
}
