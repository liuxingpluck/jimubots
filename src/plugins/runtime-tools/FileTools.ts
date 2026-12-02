/**
 * 受控工作区文件工具核心模块（Cordis Service: fileTools，归属 runtime-tools 插件）：
 * 向 ctx.tools 注册 read_file / list_dir / search_files / write_file 四个单对象入参工具；
 * 严格从当前 session.row.workspace 解析目标工作区（无绑定则明确拒绝），全路径经 workspaces.resolvePath 与
 * security.filterSafeSearchHits 执行 SEC-03 防穿越与防符号链接逃逸校验，写文件走原子临时文件重命名与可选审批闸门。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Session } from '../../Sessions.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type { ApprovalService } from '../security-gate/Approval.ts';
import type { WorkspaceInfo } from './Workspaces.ts';

declare module 'cordis' {
  interface Context {
    fileTools: FileToolsService;  /** 受控工作区文件读写与检索服务 */
  }
}

/** 读文件允许的最大物理文件大小上限（2MB，防止大文件撑爆内存）。 */
const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;

/** 读文件单次返回给模型上下文的最大文本字节上限（64KB）。 */
const MAX_READ_OUTPUT_BYTES = 64 * 1024;

/** 写文件单次允许的最大字节上限（10MB）。 */
const MAX_WRITE_FILE_BYTES = 10 * 1024 * 1024;

/** 搜索文件内容时跳过的单文件体积上限（2MB）。 */
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;

/** 列目录默认返回条目上限。 */
const DEFAULT_MAX_DIR_ENTRIES = 200;

/** 列目录允许配置的最大条目上限。 */
const HARD_MAX_DIR_ENTRIES = 1000;

/** 文件搜索默认最大命中条数。 */
const DEFAULT_MAX_SEARCH_HITS = 100;

/** 文件搜索允许配置的最大命中条数。 */
const HARD_MAX_SEARCH_HITS = 500;

/** 单条搜索命中内容最大保留字符数。 */
const MAX_SEARCH_LINE_CHARS = 300;

/** 检测二进制文件 `\0` 空字节时探查的文件头部字节数。 */
const BINARY_PROBE_BYTES = 8192;

/** 写文件模式枚举。 */
export type WriteFileMode = 'overwrite' | 'append';

/** 允许的写文件模式集合。 */
const VALID_WRITE_MODES = new Set<WriteFileMode>(['overwrite', 'append']);

/** 目录遍历时默认跳过的噪音目录名称。 */
const IGNORED_WALK_DIRS = new Set(['.git', 'node_modules']);

/** file-tools 模块运行期配置。 */
interface FileToolsRuntimeConfig {
  readonly requireWriteApproval: boolean;    /** 是否在写入文件前经 approval 审批关口 */
  readonly maxReadOutputBytes: number;       /** 读文件输出字节上限 */
  readonly maxWriteBytes: number;            /** 写文件允许的最大字节数 */
}

/** read_file 单对象入参（遵循 `#783` 规范）。 */
export interface ReadFileInput {
  readonly session: Session;        /** 发起调用的会话实例 */
  readonly workspace?: string;      /** 可选目标工作区名（缺省用当前会话活跃工作区或 default） */
  readonly path: string;            /** 工作区内相对文件路径 */
  readonly startLine?: number;      /** 可选起始行号（从 1 开始） */
  readonly endLine?: number;        /** 可选结束行号（含该行） */
}

/** list_dir 单对象入参（遵循 `#783` 规范）。 */
export interface ListDirInput {
  readonly session: Session;        /** 发起调用的会话实例 */
  readonly workspace?: string;      /** 可选目标工作区名（缺省用当前会话活跃工作区或 default） */
  readonly path?: string;           /** 可选工作区内相对目录路径（默认 .） */
  readonly maxEntries?: number;     /** 可选最大返回条目数 */
}

/** search_files 单对象入参（遵循 `#783` 规范）。 */
export interface SearchFilesInput {
  readonly session: Session;      /** 发起调用的会话实例 */
  readonly workspace?: string;    /** 可选目标工作区名（缺省用当前会话活跃工作区或 default） */
  readonly query: string;         /** 搜索关键词（匹配文件名或文件内容） */
  readonly path?: string;         /** 可选搜索起点相对路径（默认 .） */
  readonly maxHits?: number;      /** 可选最大命中条数 */
}

/** write_file 单对象入参（遵循 `#783` 规范）。 */
export interface WriteFileInput {
  readonly session: Session;        /** 发起调用的会话实例 */
  readonly workspace?: string;      /** 可选目标工作区名（缺省用当前会话活跃工作区或 default） */
  readonly path: string;            /** 工作区内目标相对文件路径 */
  readonly content: string;         /** 待写入的 UTF-8 文本内容 */
  readonly mode?: WriteFileMode;    /** 写入模式（overwrite 覆盖 / append 追加） */
  readonly signal?: AbortSignal;    /** 可选外部中止信号 */
}

/** mountFileTools 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountFileToolsInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/**
 * 解析并校验 file-tools 模块配置。
 * @param rawConfig 插件挂载入参。
 * @returns 归一化配置快照。
 */
function parseFileToolsConfig(rawConfig: unknown): FileToolsRuntimeConfig {
  let requireWriteApproval = false;
  let maxReadOutputBytes = MAX_READ_OUTPUT_BYTES;
  let maxWriteBytes = MAX_WRITE_FILE_BYTES;

  if (checks.isRecord(rawConfig)) {
    if (rawConfig.requireWriteApproval === true || rawConfig.require_write_approval === true) {
      requireWriteApproval = true;
    }
    const rawReadCap = rawConfig.maxReadBytes ?? rawConfig.max_read_bytes;
    if (typeof rawReadCap === 'number' && Number.isFinite(rawReadCap) && rawReadCap > 0) {
      maxReadOutputBytes = Math.floor(rawReadCap);
    }
    const rawWriteCap = rawConfig.maxWriteBytes ?? rawConfig.max_write_bytes;
    if (typeof rawWriteCap === 'number' && Number.isFinite(rawWriteCap) && rawWriteCap > 0) {
      maxWriteBytes = Math.floor(rawWriteCap);
    }
  }

  return {
    requireWriteApproval,    /** 是否开启写文件审批关口 */
    maxReadOutputBytes,      /** 读文件输出字节上限 */
    maxWriteBytes,           /** 写文件大小上限 */
  };
}

/**
 * 解析目标工作区（Bot 与工作区平行解耦：优先工具入参 workspace -> 会话动态 meta.workspace -> 会话默认 -> default）。
 * @param ctx Cordis 上下文句柄。
 * @param session 当前会话实例。
 * @param requestedWorkspace 可选工具显式指定的工作区名称。
 * @returns 已登记的授权工作区信息。
 */
function resolveSessionWorkspace(
  ctx: cordis.Context,
  session: Session,
  requestedWorkspace?: string,
): WorkspaceInfo {
  let workspaceName = '';
  if (typeof requestedWorkspace === 'string' && requestedWorkspace.trim().length > 0) {
    workspaceName = requestedWorkspace.trim();
  }

  if (workspaceName.length === 0) {
    const metaWorkspace = session.getMeta('workspace');
    if (typeof metaWorkspace === 'string' && metaWorkspace.trim().length > 0) {
      workspaceName = metaWorkspace.trim();
    }
  }

  if (workspaceName.length === 0) {
    const rowRecord: unknown = session.row;
    const hasRowWs = checks.isRecord(rowRecord)
      && typeof rowRecord.workspace === 'string'
      && rowRecord.workspace.trim().length > 0;
    if (hasRowWs) {
      workspaceName = (rowRecord.workspace as string).trim();
    }
  }

  if (workspaceName.length === 0) {
    workspaceName = 'default';
  }

  const workspaceInfo = ctx.workspaces.getWorkspace(workspaceName);
  if (workspaceInfo === undefined) {
    throw new security.SecurityError('SEC-03', 404, `未登记的授权工作区：${workspaceName}`);
  }
  return workspaceInfo;
}

/**
 * 从会话行或扩展元数据提取关联机器人 ID（供审批记录归因）。
 * @param session 会话实例。
 * @returns 机器人 ID 文本（缺省返回 empty 字符串）。
 */
function getSessionBotId(session: Session): string {
  const rowRecord: unknown = session.row;
  if (checks.isRecord(rowRecord) && typeof rowRecord.botId === 'string' && rowRecord.botId.trim().length > 0) {
    return rowRecord.botId.trim();
  }

  const metaBotId = session.getMeta('botId');
  if (typeof metaBotId === 'string' && metaBotId.trim().length > 0) return metaBotId.trim();

  return '';
}

/**
 * 从会话行与 `turnPolicy` 推导触发者角色标识（`guest` 角色永不允许走 AI 自动审批放行）。
 * @param session 会话实例。
 * @returns 触发者角色字符串（guest / owner / undefined）。
 */
function getSessionActorRole(session: Session): string | undefined {
  if (session.row.kind === 'guest') return 'guest';

  const turnPolicy = session.getMeta<unknown>('turnPolicy');
  if (checks.isRecord(turnPolicy) && typeof turnPolicy.role === 'string' && turnPolicy.role.trim().length > 0) {
    return turnPolicy.role.trim().toLowerCase();
  }
  const activeActorRole = session.getMeta<unknown>('activeActorRole');
  if (typeof activeActorRole === 'string' && activeActorRole.trim().length > 0) {
    return activeActorRole.trim().toLowerCase();
  }
  return undefined;
}

/**
 * 入口静态检查工作区相对路径格式，拒绝空路径、空字节、绝对路径、盘符与 `..` 穿越段。
 * @param candidatePath 候选相对路径。
 */
function assertSafeRelativeSyntax(candidatePath: string): void {
  if (candidatePath.length === 0 || candidatePath.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, '文件路径不能为空或包含非法空字节');
  }

  const hasDriveOrSlash =
    /^[A-Za-z]:/u.test(candidatePath) || candidatePath.startsWith('\\') || candidatePath.startsWith('/');
  if (hasDriveOrSlash || path.isAbsolute(candidatePath)) {
    throw new security.SecurityError('SEC-03', 403, `禁止传入绝对路径、反斜杠根路径或盘符：${candidatePath}`);
  }

  const segments = candidatePath.split(/[\\/]/u);
  if (segments.includes('..')) {
    throw new security.SecurityError('SEC-03', 403, `禁止路径穿越段 \`..\`：${candidatePath}`);
  }
}

/**
 * 判断文件缓冲区头部是否包含 `\0` 空字节（识别二进制文件）。
 * @param filePath 已通过安全核验的真实文件路径。
 * @returns 疑似二进制文件返回 true。
 */
function isBinaryFileContent(filePath: string): boolean {
  const fd = fs.openSync(filePath, 'r');
  try {
    const probeBuffer = Buffer.alloc(BINARY_PROBE_BYTES);
    const bytesRead = fs.readSync(fd, probeBuffer, 0, BINARY_PROBE_BYTES, 0);
    return probeBuffer.subarray(0, bytesRead).includes(0);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 将正整数可选参数规整到 `[1, maxLimit]` 范围。
 * @param rawValue 原始参数值。
 * @param fieldName 参数名称。
 * @param defaultValue 缺省值。
 * @param maxLimit 允许最大值。
 * @returns 校验后的正整数上限。
 */
function normalizePositiveLimit(
  rawValue: number | undefined,
  fieldName: string,
  defaultValue: number,
  maxLimit: number,
): number {
  if (rawValue === undefined) return defaultValue;

  if (!Number.isInteger(rawValue) || rawValue < 1) {
    throw new Error(`参数 ${fieldName} 必须为正整数`);
  }
  return Math.min(rawValue, maxLimit);
}

/**
 * 将磁盘文件路径转换为相对于工作区根目录的正斜杠路径。
 * @param workspaceRoot 工作区真实根目录。
 * @param realTargetPath 已核验位于工作区内的物理路径。
 * @returns POSIX 风格相对路径。
 */
function toWorkspaceRelativePath(workspaceRoot: string, realTargetPath: string): string {
  const relPath = path.relative(workspaceRoot, realTargetPath).split(path.sep).join('/');
  if (relPath.length === 0) return '.';

  return relPath;
}

/**
 * 校验待写入路径并定位其安全物理写入目标：
 * 1. 若目标已存在，直接经 ctx.workspaces.resolvePath 核验并拦截所有符号链接；
 * 2. 若目标尚不存在，逐层回溯至最深已存在祖先目录经 ctx.workspaces.resolvePath 核验，确保路径绝不逃逸。
 * @param ctx Cordis 上下文句柄。
 * @param workspaceInfo 授权工作区信息。
 * @param candidatePath 候选相对写入路径。
 * @returns 已核验的目标文件物理路径、待校验的父目录相对路径及是否存在旧文件。
 */
function resolveWriteTargetSafely(
  ctx: cordis.Context,
  workspaceInfo: WorkspaceInfo,
  candidatePath: string,
): { targetAbsPath: string; parentRelPath: string; fileExists: boolean } {
  assertSafeRelativeSyntax(candidatePath);

  const candidateAbsPath = path.resolve(workspaceInfo.root, candidatePath);
  if (candidateAbsPath === workspaceInfo.root) {
    throw new security.SecurityError('SEC-03', 400, '目标路径不能直接指向工作区根目录');
  }

  let existingStat: fs.Stats | undefined;
  try {
    existingStat = fs.lstatSync(candidateAbsPath);
  } catch {
    existingStat = undefined;
  }

  if (existingStat !== undefined) {
    //G 严禁通过符号链接（含悬空符号链接）覆盖或逃逸写文件。
    if (existingStat.isSymbolicLink()) {
      throw new security.SecurityError('SEC-03', 403, `禁止向符号链接目标写入文件：${candidatePath}`);
    }
    const verifiedExistingPath = ctx.workspaces.resolvePath(workspaceInfo.name, candidatePath);
    if (existingStat.isDirectory()) {
      throw new security.SecurityError('SEC-03', 400, `目标路径是目录，无法写入文件：${candidatePath}`);
    }
    const parentRel = toWorkspaceRelativePath(workspaceInfo.root, path.dirname(verifiedExistingPath));
    return {
      targetAbsPath: verifiedExistingPath,
      parentRelPath: parentRel,
      fileExists: true,
    };
  }

  //M 目标尚不存在：沿相对路径逐级向上查找最近已存在目录并经 resolvePath 做 SEC-03 核验。
  const normalizedPosix = path.posix.normalize(candidatePath.replaceAll('\\', '/'));
  const parts = normalizedPosix.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  if (parts.length === 0) {
    throw new security.SecurityError('SEC-03', 400, `非法目标文件路径：${candidatePath}`);
  }

  let ancestorRel = '.';
  for (let depth = parts.length - 1; depth >= 1; depth -= 1) {
    const prefixRel = parts.slice(0, depth).join('/');
    const probeAbs = path.resolve(workspaceInfo.root, prefixRel);
    let probeLstat: fs.Stats | undefined;
    try {
      probeLstat = fs.lstatSync(probeAbs);
    } catch {
      probeLstat = undefined;
    }
    if (probeLstat !== undefined) {
      if (probeLstat.isSymbolicLink()) {
        ctx.workspaces.resolvePath(workspaceInfo.name, prefixRel);
      }
      if (!probeLstat.isDirectory()) {
        throw new security.SecurityError('SEC-03', 400, `父路径不是目录，无法创建文件：${prefixRel}`);
      }
      ancestorRel = prefixRel;
      break;
    }
  }

  const verifiedAncestor = ctx.workspaces.resolvePath(workspaceInfo.name, ancestorRel);
  const parentParts = parts.slice(0, -1);
  let parentRelPath = '.';
  if (parentParts.length > 0) {
    parentRelPath = parentParts.join('/');
  }
  const targetAbsPath = path.resolve(workspaceInfo.root, ...parts);
  //G 二次前缀核验：确保最终目标绝对路径严格位于工作区真实根目录内。
  if (verifiedAncestor.length === 0 || !targetAbsPath.startsWith(workspaceInfo.root + path.sep)) {
    throw new security.SecurityError('SEC-03', 403, `写入目标越出工作区边界：${candidatePath}`);
  }

  return {
    targetAbsPath,
    parentRelPath,
    fileExists: false,
  };
}

/**
 * 受控工作区文件工具服务（Cordis Service: fileTools）。
 */
export class FileToolsService extends cordis.Service {
  private requireWriteApproval: boolean;               /** 写文件前是否要求 approval 审批 */
  private readonly maxReadOutputBytes: number;         /** 读文件输出字节上限 */
  private readonly maxWriteBytes: number;              /** 写文件最大允许字节数 */

  /**
   * 初始化文件工具服务并向 ctx.tools 注册四个受 SEC-03 严格保护的文件工具。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'fileTools');
    const parsedConfig = parseFileToolsConfig(rawConfig);
    this.requireWriteApproval = parsedConfig.requireWriteApproval;
    this.maxReadOutputBytes = parsedConfig.maxReadOutputBytes;
    this.maxWriteBytes = parsedConfig.maxWriteBytes;
    this.registerTools();
  }

  /**
   * 运行期切换写文件是否走 approval 审批关口（主要供测试与配置动态调整使用）。
   * @param enabled 是否开启写文件审批。
   */
  setRequireWriteApproval(enabled: boolean): void {
    this.requireWriteApproval = enabled;
  }

  /**
   * 读取授权工作区内的文本文件内容（支持 startLine/endLine 行切片并限制大体积防爆上下文）。
   * @param input 单对象读文件入参。
   * @returns 带行号的文本片段或空文件提示。
   */
  async readFile(input: ReadFileInput): Promise<string> {
    const workspaceInfo = resolveSessionWorkspace(this.ctx, input.session, input.workspace);
    const candidatePath = input.path.trim();
    const safeFilePath = this.ctx.workspaces.resolvePath(workspaceInfo.name, candidatePath);

    const fileStats = fs.statSync(safeFilePath);
    if (!fileStats.isFile()) {
      throw new security.SecurityError('SEC-03', 400, `目标不是普通文件：${candidatePath}`);
    }
    if (fileStats.size > MAX_READ_FILE_BYTES) {
      throw new Error(
        `文件体积过大（${String(fileStats.size)} bytes），超过 ${String(MAX_READ_FILE_BYTES)} bytes 读取上限`,
      );
    }
    if (fileStats.size > 0 && isBinaryFileContent(safeFilePath)) {
      throw new Error(`拒绝读取二进制文件为文本：${candidatePath}`);
    }

    let startLine = 1;
    if (input.startLine !== undefined) {
      if (!Number.isInteger(input.startLine) || input.startLine < 1) {
        throw new Error('参数 startLine 必须为正整数');
      }
      startLine = input.startLine;
    }

    let endLine: number | undefined;
    if (input.endLine !== undefined) {
      if (!Number.isInteger(input.endLine) || input.endLine < startLine) {
        throw new Error('参数 endLine 必须为大于等于 startLine 的正整数');
      }
      endLine = input.endLine;
    }

    const rawText = fs.readFileSync(safeFilePath, 'utf8');
    if (rawText.length === 0) return '（空文件）';

    const allLines = rawText.split(/\r?\n/u);
    if (startLine > allLines.length) {
      return `（请求起始行 ${String(startLine)} 超出总行数 ${String(allLines.length)}）`;
    }

    const effectiveEnd = Math.min(endLine ?? allLines.length, allLines.length);
    const outputLines: string[] = [];
    let accumulatedBytes = 0;
    let truncated = false;

    for (let lineIdx = startLine - 1; lineIdx < effectiveEnd; lineIdx += 1) {
      const formattedLine = `${String(lineIdx + 1)}: ${allLines[lineIdx]}`;
      const lineBytes = Buffer.byteLength(formattedLine, 'utf8') + 1;
      if (accumulatedBytes + lineBytes > this.maxReadOutputBytes && outputLines.length > 0) {
        truncated = true;
        break;
      }
      if (lineBytes > this.maxReadOutputBytes && outputLines.length === 0) {
        outputLines.push(`${formattedLine.slice(0, this.maxReadOutputBytes)}... [单行超长已截断]`);
        truncated = true;
        break;
      }
      outputLines.push(formattedLine);
      accumulatedBytes += lineBytes;
    }

    if (truncated) {
      outputLines.push(
        `... [内容已截断：超出 ${String(this.maxReadOutputBytes)} bytes 上限，`
          + `总行数 ${String(allLines.length)}，请用 startLine/endLine 分段读取]`,
      );
    }
    return outputLines.join('\n');
  }

  /**
   * 列出授权工作区内指定目录的安全条目（目录带 `/` 后缀，逐条经 SEC-03 核验剔除越界符号链接）。
   * @param input 单对象列目录入参。
   * @returns 排序后的目录条目列表文本。
   */
  async listDir(input: ListDirInput): Promise<string> {
    const workspaceInfo = resolveSessionWorkspace(this.ctx, input.session, input.workspace);
    const candidatePath = (input.path ?? '.').trim();
    const safeDirPath = this.ctx.workspaces.resolvePath(workspaceInfo.name, candidatePath);
    const maxEntries = normalizePositiveLimit(
      input.maxEntries,
      'maxEntries',
      DEFAULT_MAX_DIR_ENTRIES,
      HARD_MAX_DIR_ENTRIES,
    );

    const dirStats = fs.statSync(safeDirPath);
    if (!dirStats.isDirectory()) {
      throw new security.SecurityError('SEC-03', 400, `目标不是目录：${candidatePath}`);
    }

    const rawEntries = fs.readdirSync(safeDirPath, { withFileTypes: true });
    const dirRelPrefix = toWorkspaceRelativePath(workspaceInfo.root, safeDirPath);
    const verifiedLabels: string[] = [];

    for (const dirEntry of rawEntries) {
      let entryRel = dirEntry.name;
      if (dirRelPrefix !== '.') {
        entryRel = `${dirRelPrefix}/${dirEntry.name}`;
      }
      //G SEC-03：对每个子项（含符号链接）逐条核验 realpath 位于工作区之内，越界静默跳过。
      const safeHits = security.filterSafeSearchHits(workspaceInfo.root, [entryRel]);
      if (safeHits.length === 0) {
        continue;
      }
      const realEntryPath = safeHits[0];
      let isDir: boolean;
      try {
        isDir = fs.statSync(realEntryPath).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        verifiedLabels.push(`${dirEntry.name}/`);
        continue;
      }
      verifiedLabels.push(dirEntry.name);
    }

    verifiedLabels.sort((left, right) => {
      const leftIsDir = left.endsWith('/');
      const rightIsDir = right.endsWith('/');
      if (leftIsDir !== rightIsDir) {
        if (leftIsDir) return -1;

        return 1;
      }
      return left.localeCompare(right);
    });

    if (verifiedLabels.length === 0) return '（空目录）';

    const sliced = verifiedLabels.slice(0, maxEntries);
    if (verifiedLabels.length > maxEntries) {
      sliced.push(`... [共 ${String(verifiedLabels.length)} 项，已按 maxEntries=${String(maxEntries)} 截断]`);
    }
    return sliced.join('\n');
  }

  /**
   * 在授权工作区内安全检索文件与正文匹配项：
   * 入口拦截非法路径，遍历候选列表全部经 security.filterSafeSearchHits（SEC-03）逐条核验。
   * @param input 单对象搜索入参。
   * @returns 匹配的文件与行摘要文本。
   */
  async searchFiles(input: SearchFilesInput): Promise<string> {
    const workspaceInfo = resolveSessionWorkspace(this.ctx, input.session, input.workspace);
    const cleanQuery = input.query;
    if (cleanQuery.length === 0) {
      throw new Error('参数 query 不能为空字符串');
    }

    const candidateStartPath = (input.path ?? '.').trim();
    const maxHits = normalizePositiveLimit(
      input.maxHits,
      'maxHits',
      DEFAULT_MAX_SEARCH_HITS,
      HARD_MAX_SEARCH_HITS,
    );

    const verifiedStartPath = this.ctx.workspaces.resolvePath(workspaceInfo.name, candidateStartPath);
    const candidateRelFiles = this.collectSearchCandidateFiles(workspaceInfo.root, verifiedStartPath);

    //G SEC-03 核心要求：全部候选命中文件统一经 security.filterSafeSearchHits 核验真实边界。
    const safeRealFiles = security.filterSafeSearchHits(workspaceInfo.root, candidateRelFiles);
    const hitLines: string[] = [];

    for (const safeFilePath of safeRealFiles) {
      if (hitLines.length >= maxHits) {
        break;
      }
      const relPath = toWorkspaceRelativePath(workspaceInfo.root, safeFilePath);
      if (relPath.includes(cleanQuery)) {
        hitLines.push(`${relPath} [filename]`);
        if (hitLines.length >= maxHits) {
          break;
        }
      }

      let fileStats: fs.Stats;
      try {
        fileStats = fs.statSync(safeFilePath);
      } catch {
        continue;
      }
      if (!fileStats.isFile() || fileStats.size === 0 || fileStats.size > MAX_SEARCH_FILE_BYTES) {
        continue;
      }
      if (isBinaryFileContent(safeFilePath)) {
        continue;
      }

      const fileLines = fs.readFileSync(safeFilePath, 'utf8').split(/\r?\n/u);
      for (let lineIdx = 0; lineIdx < fileLines.length; lineIdx += 1) {
        if (hitLines.length >= maxHits) {
          break;
        }
        const lineText = fileLines[lineIdx];
        if (!lineText.includes(cleanQuery)) {
          continue;
        }
        let snippet = lineText.trim();
        if (snippet.length > MAX_SEARCH_LINE_CHARS) {
          snippet = `${snippet.slice(0, MAX_SEARCH_LINE_CHARS)}...`;
        }
        hitLines.push(`${relPath}:${String(lineIdx + 1)}: ${snippet}`);
      }
    }

    if (hitLines.length === 0) return '未找到匹配结果';

    return hitLines.join('\n');
  }

  /**
   * 在授权工作区内安全写入文件（overwrite / append）：
   * 严格执行 SEC-03 路径与符号链接防逃逸校验、可选 SEC-01 写审批关口、以及同目录临时文件原子重命名。
   * @param input 单对象写文件入参。
   * @returns 写入成功摘要文本。
   */
  async writeFile(input: WriteFileInput): Promise<string> {
    const workspaceInfo = resolveSessionWorkspace(this.ctx, input.session, input.workspace);
    const candidatePath = input.path.trim();
    const writeMode = input.mode ?? 'overwrite';
    if (!VALID_WRITE_MODES.has(writeMode)) {
      throw new Error(`不支持的 write_file mode：${String(writeMode)}`);
    }

    const incomingBytes = Buffer.byteLength(input.content, 'utf8');
    if (incomingBytes > this.maxWriteBytes) {
      throw new Error(`写入内容过大（${String(incomingBytes)} bytes），超过 ${String(this.maxWriteBytes)} bytes 上限`);
    }

    const resolvedTarget = resolveWriteTargetSafely(this.ctx, workspaceInfo, candidatePath);

    //G 开启写审批策略时必须 fail-closed：approval 服务未挂载则拒绝写入，绝不静默放行（SEC-01）。
    if (this.requireWriteApproval) {
      const approvalService = this.getApprovalService();
      if (approvalService === undefined) {
        throw new security.SecurityError('SEC-01', 503, 'approval 审批服务未挂载，拒绝执行 write_file');
      }
      const writeDetail =
        `workspace=${workspaceInfo.name}\npath=${candidatePath}\nmode=${writeMode}\nbytes=${String(incomingBytes)}`;
      const approvalDecision = await approvalService.requestApproval({
        kind: 'write_file',
        summary: `写入工作区文件：${candidatePath}`,
        detail: writeDetail,
        sessionId: input.session.row.id,
        botId: getSessionBotId(input.session),
        workspace: workspaceInfo.name,
        actorRole: getSessionActorRole(input.session),
        signal: input.signal,
      });
      if (!approvalDecision.approved) {
        throw new security.SecurityError('SEC-01', 403, `写入文件未获审批通过：${approvalDecision.note}`);
      }
    }

    if (input.signal?.aborted === true) {
      throw new Error('未执行：会话已停止');
    }

    //M 确保父目录存在并再次经 workspaces.resolvePath 复核父目录真实路径仍在工作区之内。
    const parentDir = path.dirname(resolvedTarget.targetAbsPath);
    fs.mkdirSync(parentDir, { recursive: true });
    const verifiedParentDir = this.ctx.workspaces.resolvePath(workspaceInfo.name, resolvedTarget.parentRelPath);
    const safeTargetAbsPath = path.join(verifiedParentDir, path.basename(resolvedTarget.targetAbsPath));

    let finalContent = input.content;
    if (writeMode === 'append' && resolvedTarget.fileExists) {
      const existingContent = fs.readFileSync(safeTargetAbsPath, 'utf8');
      finalContent = existingContent + input.content;
      const totalBytes = Buffer.byteLength(finalContent, 'utf8');
      if (totalBytes > this.maxWriteBytes) {
        throw new Error(`追加后文件体积超出 ${String(this.maxWriteBytes)} bytes 上限`);
      }
    }

    //M 同目录独占创建临时文件再原子 rename 替换，消除半写入损坏与符号链接竞态风险。
    const tempFileName = `.jimubots-tmp-${String(process.pid)}-${crypto.randomBytes(6).toString('hex')}`;
    const tempFilePath = path.join(verifiedParentDir, tempFileName);
    try {
      fs.writeFileSync(tempFilePath, finalContent, { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(tempFilePath, safeTargetAbsPath);
    } catch (writeError: unknown) {
      fs.rmSync(tempFilePath, { force: true });
      throw writeError;
    }

    //G 落盘后再次经 ctx.workspaces.resolvePath 复验最终物理位置仍在工作区内。
    this.ctx.workspaces.resolvePath(workspaceInfo.name, candidatePath);
    const writtenBytes = Buffer.byteLength(finalContent, 'utf8');
    return `已写入 ${candidatePath}（mode=${writeMode}, ${String(writtenBytes)} bytes）`;
  }

  /**
   * 向 ctx.tools 注册四个工作区文件工具（绑定到 Cordis effect 生命周期，卸载自动注销）。
   */
  private registerTools(): void {
    this.ctx.tools.register({
      name: 'read_file',
      description: '读取指定工作区（默认当前会话工作区或 default）内的文本文件内容，支持 startLine/endLine，禁止越界',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '可选目标工作区名称（省略时用当前活跃工作区或 default）' },
          path: { type: 'string', description: '工作区内相对文件路径' },
          startLine: { type: 'integer', minimum: 1, description: '可选起始行号（从 1 开始）' },
          endLine: { type: 'integer', minimum: 1, description: '可选结束行号（包含该行）' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      requiredParams: ['path'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 read_file 工具调用。 */
      run: async (args, session) => {
        if (typeof args.path !== 'string') {
          throw new Error('参数 path 必须为字符串');
        }
        let workspace: string | undefined;
        if (typeof args.workspace === 'string') {
          workspace = args.workspace;
        }
        let startLine: number | undefined;
        if (typeof args.startLine === 'number') {
          startLine = args.startLine;
        }
        let endLine: number | undefined;
        if (typeof args.endLine === 'number') {
          endLine = args.endLine;
        }
        return this.readFile({ session, workspace, path: args.path, startLine, endLine });
      },
    });

    this.ctx.tools.register({
      name: 'list_dir',
      description: '列出指定工作区（默认当前活跃工作区或 default）内目录的文件与子目录（自动过滤越界符号链接）',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '可选目标工作区名称（省略时用当前活跃工作区或 default）' },
          path: { type: 'string', description: '工作区内相对目录路径（缺省为工作区根目录 .）' },
          maxEntries: { type: 'integer', minimum: 1, maximum: HARD_MAX_DIR_ENTRIES, description: '最大返回条目数' },
        },
        additionalProperties: false,
      },
      requiredParams: [],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 list_dir 工具调用。 */
      run: async (args, session) => {
        let workspace: string | undefined;
        if (typeof args.workspace === 'string') {
          workspace = args.workspace;
        }
        let targetPath: string | undefined;
        if (typeof args.path === 'string') {
          targetPath = args.path;
        }
        let maxEntries: number | undefined;
        if (typeof args.maxEntries === 'number') {
          maxEntries = args.maxEntries;
        }
        return this.listDir({ session, workspace, path: targetPath, maxEntries });
      },
    });

    this.ctx.tools.register({
      name: 'search_files',
      description: '在指定工作区（默认当前活跃工作区或 default）内搜索文件名与文本内容，逐条校验 SEC-03 工作区边界',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '可选目标工作区名称（省略时用当前活跃工作区或 default）' },
          query: { type: 'string', description: '检索关键词' },
          path: { type: 'string', description: '可选搜索起始相对路径（默认 .）' },
          maxHits: { type: 'integer', minimum: 1, maximum: HARD_MAX_SEARCH_HITS, description: '最大命中条数' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      requiredParams: ['query'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 search_files 工具调用。 */
      run: async (args, session) => {
        if (typeof args.query !== 'string') {
          throw new Error('参数 query 必须为字符串');
        }
        let workspace: string | undefined;
        if (typeof args.workspace === 'string') {
          workspace = args.workspace;
        }
        let targetPath: string | undefined;
        if (typeof args.path === 'string') {
          targetPath = args.path;
        }
        let maxHits: number | undefined;
        if (typeof args.maxHits === 'number') {
          maxHits = args.maxHits;
        }
        return this.searchFiles({ session, workspace, query: args.query, path: targetPath, maxHits });
      },
    });

    this.ctx.tools.register({
      name: 'write_file',
      description: '在指定工作区（默认当前活跃工作区或 default）内安全写入或追加文本文件（原子重命名 + SEC-03）',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '可选目标工作区名称（省略时用当前活跃工作区或 default）' },
          path: { type: 'string', description: '工作区内目标相对文件路径' },
          content: { type: 'string', description: '写入的文本内容' },
          mode: { type: 'string', enum: ['overwrite', 'append'], description: '写入模式：overwrite 或 append' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      requiredParams: ['path', 'content'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 write_file 工具调用。 */
      run: async (args, session, signal) => {
        if (typeof args.path !== 'string' || typeof args.content !== 'string') {
          throw new Error('参数 path 与 content 必须为字符串');
        }
        let workspace: string | undefined;
        if (typeof args.workspace === 'string') {
          workspace = args.workspace;
        }
        let mode: WriteFileMode | undefined;
        if (typeof args.mode === 'string') {
          mode = args.mode as WriteFileMode;
        }
        return this.writeFile({ session, workspace, path: args.path, content: args.content, mode, signal });
      },
    });
  }

  /**
   * 递归收集搜索起点下的候选相对文件路径（仅采集工作区边界内节点并防范符号链接死循环）。
   * @param workspaceRoot 工作区真实根目录。
   * @param verifiedStartPath 已通过 SEC-03 校验的起点真实物理路径。
   * @returns 相对工作区根目录的候选文件路径数组。
   */
  private collectSearchCandidateFiles(workspaceRoot: string, verifiedStartPath: string): string[] {
    const startStats = fs.statSync(verifiedStartPath);
    if (startStats.isFile()) return [toWorkspaceRelativePath(workspaceRoot, verifiedStartPath)];
    if (!startStats.isDirectory()) return [];

    const candidateRelPaths: string[] = [];
    const visitedRealDirs = new Set<string>();
    const walkDir = (realDirPath: string): void => {
      if (visitedRealDirs.has(realDirPath)) return;

      visitedRealDirs.add(realDirPath);
      const entries = fs.readdirSync(realDirPath, { withFileTypes: true });
      const dirRel = toWorkspaceRelativePath(workspaceRoot, realDirPath);

      for (const entry of entries) {
        if (IGNORED_WALK_DIRS.has(entry.name)) {
          continue;
        }
        let candidateRel = entry.name;
        if (dirRel !== '.') {
          candidateRel = `${dirRel}/${entry.name}`;
        }

        if (entry.isSymbolicLink()) {
          const safeHits = security.filterSafeSearchHits(workspaceRoot, [candidateRel]);
          if (safeHits.length === 0) {
            continue;
          }
          let targetStats: fs.Stats;
          try {
            targetStats = fs.statSync(safeHits[0]);
          } catch {
            continue;
          }
          if (targetStats.isDirectory()) {
            walkDir(safeHits[0]);
            continue;
          }
          if (targetStats.isFile()) {
            candidateRelPaths.push(candidateRel);
          }
          continue;
        }

        if (entry.isDirectory()) {
          walkDir(path.join(realDirPath, entry.name));
          continue;
        }
        if (entry.isFile()) {
          candidateRelPaths.push(candidateRel);
        }
      }
    };

    walkDir(verifiedStartPath);
    candidateRelPaths.sort();
    return candidateRelPaths;
  }

  /**
   * 安全获取可选挂载的 approval 审批服务实例（未挂载时返回 undefined）。
   * @returns ApprovalService 实例或 undefined。
   */
  private getApprovalService(): ApprovalService | undefined {
    return this.ctx.get('approval');
  }
}

/**
 * 幂等挂载 fileTools 安全工作区文件工具服务（已挂载时直接返回，防止与 runtime-tools 混配时重复注册工具）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountFileTools(input: MountFileToolsInput): void {
  if (input.ctx.get('fileTools') !== undefined) return;

  new FileToolsService(input.ctx, input.rawConfig);
}
