/**
 * 知识库双层架构原子 Markdown 正文磁盘仓储（Strict SEC-03 + Atomic tmp/fsync/rename + SHA-256 摘要校验）：
 * 1. 严格守卫 `<dataDir>/knowledge/docs/<docId>.md` 路径边界，拦截路径穿越、盘符、反斜杠、编码绕过及符号链接逃逸（SEC-03）；
 * 2. 所有正文写入统一先写同目录 `.tmp` 并 `fsyncSync`，再执行原子 `renameSync` 覆盖（含 Windows `EPERM/EBUSY/EACCES` 退避重试）；
 * 3. 读取时强制核验文件物理定位（非符号链接）与 SHA-256 摘要，杜绝半截写入与静默漂移；
 * 4. 严禁在本模块引入 `bun:sqlite`（保持纯文件系统与密码学原语，由独立数据库仓储管理 SSOT 元数据）。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as security from '../../../../src/utils/Security.ts';

/** 独立知识库扩展正文索引组件名（严格遵循 `#762` 新增组件通道，零修改 `kb_docs` 旧表）。 */
export const KB_CONTENT_REFS_COMPONENT = 'knowledge_content_refs';

/** 独立知识库扩展正文索引组件版本号。 */
export const KB_CONTENT_REFS_VERSION = 1;

/** 知识库根目录下的正文子目录名称（`<dataDir>/knowledge/docs`）。 */
export const KB_DOCS_SUBDIR = 'docs';

/** 合法文档主键校验正则（允许字母数字起头，含字母数字/下划线/短横线，最长 128 字符）。 */
const SAFE_KB_DOC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

/** 合法相对路径校验正则（严格锁定 `docs/<docId>.md` 单层安全落盘布局）。 */
const SAFE_KB_RELATIVE_PATH_RE = /^docs\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.md$/u;

/** 禁止的编码逃逸或危险字符特征正则。 */
const FORBIDDEN_DOC_PATH_CHARS_RE = /[\0\r\n\\:%/]/u;

/** 禁止的相对路径编码逃逸正则。 */
const FORBIDDEN_REL_PATH_CHARS_RE = /[\0\r\n\\:%]|\/\/|\.\./u;

/** Windows 文件占用/杀软句柄锁定瞬态错误码集合（仅对这三种错误做有界退避重试）。 */
const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** 原子重命名瞬态锁定退避毫秒序列（20/50/100/200ms）。 */
const RENAME_RETRY_BACKOFF_MS = [20, 50, 100, 200] as const;

/** 文档正文物理存储形态标识。 */
export type KbContentStorageMode = 'disk_md' | 'inline';

/** 文档正文完整性核验状态枚举。 */
export type KbContentIntegrityStatus =
  | 'verified'
  | 'hash_mismatch'
  | 'missing_file'
  | 'inline_legacy'
  | 'security_blocked';

/** 原子写入 Markdown 正文结果元数据。 */
export interface MarkdownWriteResult {
  readonly docId: string;           /** 目标文档唯一标识 */
  readonly relativePath: string;    /** 相对 `<dataDir>/knowledge` 的规范 POSIX 路径（如 `docs/kb_xxx.md`） */
  readonly filePath: string;        /** 经真实路径校验后的磁盘物理路径 */
  readonly sha256: string;          /** 正文 UTF-8 字节的 SHA-256 十六进制摘要 */
  readonly bytes: number;           /** 正文 UTF-8 字节长度 */
}

/** 校验并读取磁盘 Markdown 正文的结果对象。 */
export interface MarkdownReadResult {
  readonly exists: boolean;                        /** 物理 `.md` 文件是否存在 */
  readonly integrity: KbContentIntegrityStatus;    /** 摘要与安全核验结论 */
  readonly content: string;                        /** 读取到的正文（缺失或阻塞时为空串） */
  readonly actualHash: string | null;              /** 实际计算出的 SHA-256 摘要（缺失为 null） */
  readonly bytes: number;                          /** 磁盘文件字节数 */
  readonly filePath: string;                       /** 安全校验后的目标路径 */
  readonly errorMessage?: string;                  /** 非 verified 时的诊断说明 */
}

/** 单个文档主键及可选相对路径的合法路径解析结果。 */
export interface SafeDocPathResolution {
  readonly docId: string;           /** 校验通过的文档 ID */
  readonly relativePath: string;    /** 规范 POSIX 相对路径（`docs/<docId>.md`） */
  readonly docsRootReal: string;    /** 经 `realpathSync` 校验的 `docs/` 真实根目录 */
  readonly targetPath: string;      /** 最终安全落盘物理文件绝对路径 */
}

/** `MarkdownDocStore` 构造配置。 */
export interface MarkdownDocStoreOptions {
  readonly dataDir: string;    /** 知识库数据根目录（实际落盘至 `<dataDir>/knowledge/docs/<docId>.md`） */
}

/** `MarkdownDocStore.writeDocAtomicSync` 入参对象（`#783`）。 */
export interface WriteMarkdownDocInput {
  readonly docId: string;      /** 目标文档主键 */
  readonly content: string;    /** 待落盘完整 Markdown 正文文本 */
}

/** `MarkdownDocStore.readDocVerifiedSync` 入参对象（`#783`）。 */
export interface ReadMarkdownDocInput {
  readonly docId: string;             /** 目标文档主键 */
  readonly relativePath?: string;     /** DB 元数据记录的相对路径（用于一致性核验） */
  readonly expectedHash?: string;     /** DB 记录的期望 SHA-256 摘要 */
  readonly strict?: boolean;          /** 缺失或哈希不一致时是否立即抛错（默认 false） */
}

/** `MarkdownDocStore.deleteDocSync` 入参对象（`#783`）。 */
export interface DeleteMarkdownDocInput {
  readonly docId: string;             /** 目标文档主键 */
  readonly relativePath?: string;     /** DB 元数据记录的相对路径 */
}

/** `MarkdownDocStore` 文件校验与持久化异常。 */
export class KnowledgeMarkdownStorageError extends Error {
  readonly statusCode: number;    /** 建议 HTTP 响应状态码 */
  readonly code: string;          /** 结构化错误编码 */

  /**
   * 构造磁盘 Markdown 仓储异常。
   * @param statusCode HTTP 状态码。
   * @param code 错误码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'KnowledgeMarkdownStorageError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * 计算文本 UTF-8 字节流的 SHA-256 十六进制摘要与字节大小。
 * @param rawContent 原始正文字符串。
 * @returns UTF-8 Buffer、SHA-256 十六进制串与字节数。
 */
export function computeMarkdownSha256(rawContent: string): {
  readonly buffer: Buffer;    /** UTF-8 编码后的二进制缓冲 */
  readonly sha256: string;    /** 小写十六进制 SHA-256 摘要 */
  readonly bytes: number;     /** UTF-8 字节长度 */
} {
  const buffer = Buffer.from(rawContent, 'utf8');
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    buffer,
    sha256,
    bytes: buffer.byteLength,
  };
}

/**
 * 同步有界延时等待（仅在 Windows `renameSync` 遇文件锁定瞬态错误时退避重放，避免降级原地覆盖）。
 * @param delayMs 等待毫秒数。
 */
function sleepSyncBounded(delayMs: number): void {
  if (delayMs <= 0) return;

  try {
    const waitBuffer = new SharedArrayBuffer(4);
    const waitView = new Int32Array(waitBuffer);
    Atomics.wait(waitView, 0, 0, delayMs);
    return;
  } catch {
    const deadline = Date.now() + delayMs;
    while (Date.now() < deadline) {
      //G SharedArrayBuffer 受限环境下的有界忙等兜底。
    }
  }
}

/**
 * 校验并归一化单个文档主键与相对路径，拦截路径穿越、盘符、编码绕过及非白名单字符（SEC-03）。
 * @param input 待核验的文档主键与可选相对路径。
 * @returns 规范化的文档 ID 与标准相对路径 `docs/<docId>.md`。
 */
export function validateSafeDocIdentifier(input: {
  readonly docId: string;             /** 待校验文档 ID */
  readonly relativePath?: string;     /** 可选 DB 存储相对路径 */
}): { readonly docId: string; readonly relativePath: string } {
  const cleanDocId = input.docId.trim();
  if (cleanDocId.length === 0) {
    throw new security.SecurityError('SEC-03', 403, '知识库文档 ID 不能为空');
  }
  if (cleanDocId === '.' || cleanDocId === '..' || FORBIDDEN_DOC_PATH_CHARS_RE.test(cleanDocId)) {
    throw new security.SecurityError('SEC-03', 403, `禁止在文档 ID 中包含路径分隔符、盘符或穿越字符：${cleanDocId}`);
  }
  if (!SAFE_KB_DOC_ID_RE.test(cleanDocId)) {
    throw new security.SecurityError('SEC-03', 403, `文档 ID 格式非法，拒绝映射至磁盘文件：${cleanDocId}`);
  }

  const canonicalRelPath = `${KB_DOCS_SUBDIR}/${cleanDocId}.md`;
  if (input.relativePath !== undefined) {
    const cleanRelPath = input.relativePath.trim();
    if (
      cleanRelPath.length === 0
      || FORBIDDEN_REL_PATH_CHARS_RE.test(cleanRelPath)
      || !SAFE_KB_RELATIVE_PATH_RE.test(cleanRelPath)
    ) {
      throw new security.SecurityError('SEC-03', 403, `知识库正文相对路径非法（SEC-03）：${cleanRelPath}`);
    }
    if (cleanRelPath !== canonicalRelPath) {
      throw new security.SecurityError(
        'SEC-03',
        403,
        `知识库文档指针越界或不匹配：${cleanRelPath} !== ${canonicalRelPath}`,
      );
    }
  }

  return {
    docId: cleanDocId,
    relativePath: canonicalRelPath,
  };
}

/**
 * 原子将临时文件重命名为目标 Markdown 文件（仅对 Windows EPERM/EBUSY/EACCES 执行退避重试）。
 * @param input 源临时路径与目标物理路径。
 */
function renameSyncAtomicWithRetry(input: {
  readonly tempPath: string;      /** 已 fsync 的同目录临时文件路径 */
  readonly targetPath: string;    /** 正式目标 `.md` 文件路径 */
}): void {
  const maxAttempts = RENAME_RETRY_BACKOFF_MS.length + 1;
  let lastError: unknown;
  for (let attemptIdx = 0; attemptIdx < maxAttempts; attemptIdx += 1) {
    try {
      fs.renameSync(input.tempPath, input.targetPath);
      return;
    } catch (renameErr: unknown) {
      lastError = renameErr;
      const errCode = (renameErr as NodeJS.ErrnoException | null)?.code;
      const isRetryable = typeof errCode === 'string' && RETRYABLE_RENAME_ERROR_CODES.has(errCode);
      const retryDelayMs = RENAME_RETRY_BACKOFF_MS[attemptIdx];
      if (!isRetryable || retryDelayMs === undefined) {
        throw renameErr;
      }
      sleepSyncBounded(retryDelayMs);
    }
  }
  throw lastError;
}

/**
 * 知识库原生 Markdown 磁盘正文仓储：管控 `<dataDir>/knowledge/docs/<docId>.md` 的 SEC-03 安全解析、原子写盘与摘要校验。
 */
export class MarkdownDocStore {
  private readonly knowledgeDir: string;    /** 知识库根目录（`<dataDir>/knowledge`） */
  private readonly docsDir: string;         /** Markdown 正文目录（`<dataDir>/knowledge/docs`） */

  /**
   * 构造磁盘 Markdown 正文仓储实例。
   * @param options 含数据根目录的构造参数。
   */
  constructor(options: MarkdownDocStoreOptions) {
    const resolvedDataDir = path.resolve(options.dataDir);
    this.knowledgeDir = path.join(resolvedDataDir, 'knowledge');
    this.docsDir = path.join(this.knowledgeDir, KB_DOCS_SUBDIR);
  }

  /**
   * 获取 `<dataDir>/knowledge/docs` 目录路径。
   * @returns Markdown 正文目录绝对路径。
   */
  getDocsDirPath(): string {
    return this.docsDir;
  }

  /**
   * 确保知识库 `docs/` 根目录存在且其自身及父级 `knowledge/` 目录绝非符号链接，再严格校核目标文件路径边界（SEC-03）。
   * @param input 目标文档 ID、可选相对路径与是否自动创建目录标志。
   * @returns 校验通过的规范路径信息。
   */
  resolveSafeDocPath(input: {
    readonly docId: string;               /** 目标文档 ID */
    readonly relativePath?: string;       /** 可选相对路径指针 */
    readonly ensureDir?: boolean;         /** 目录缺失时是否自动创建（写入时为 true） */
  }): SafeDocPathResolution {
    const validatedIds = validateSafeDocIdentifier({
      docId: input.docId,
      relativePath: input.relativePath,
    });

    if (fs.existsSync(this.knowledgeDir) && fs.lstatSync(this.knowledgeDir).isSymbolicLink()) {
      throw new security.SecurityError('SEC-03', 403, '禁止知识库根目录使用符号链接（SEC-03）');
    }
    if (fs.existsSync(this.docsDir) && fs.lstatSync(this.docsDir).isSymbolicLink()) {
      throw new security.SecurityError('SEC-03', 403, '禁止知识库正文目录 docs/ 使用符号链接（SEC-03）');
    }

    if (input.ensureDir === true && !fs.existsSync(this.docsDir)) {
      fs.mkdirSync(this.docsDir, { recursive: true });
    }

    let docsRootReal = path.resolve(this.docsDir);
    if (fs.existsSync(this.docsDir)) {
      docsRootReal = fs.realpathSync(this.docsDir);
    }

    const fileName = `${validatedIds.docId}.md`;
    const candidatePath = path.resolve(docsRootReal, fileName);
    if (path.dirname(candidatePath) !== docsRootReal || !candidatePath.startsWith(docsRootReal + path.sep)) {
      throw new security.SecurityError('SEC-03', 403, `知识库文档路径越出 docs/ 安全边界：${fileName}`);
    }

    if (fs.existsSync(candidatePath)) {
      const targetLstat = fs.lstatSync(candidatePath);
      if (targetLstat.isSymbolicLink()) {
        throw new security.SecurityError('SEC-03', 403, `禁止通过符号链接读写知识库正文：${fileName}`);
      }
      if (!targetLstat.isFile()) {
        throw new security.SecurityError('SEC-03', 403, `知识库正文目标路径不是普通文件：${fileName}`);
      }

      const realTargetPath = fs.realpathSync(candidatePath);
      if (!realTargetPath.startsWith(docsRootReal + path.sep)) {
        throw new security.SecurityError('SEC-03', 403, `知识库文档物理路径越出 docs/ 根目录：${fileName}`);
      }
    }

    return {
      docId: validatedIds.docId,
      relativePath: validatedIds.relativePath,
      docsRootReal,
      targetPath: candidatePath,
    };
  }

  /**
   * 原子写入 `<dataDir>/knowledge/docs/<docId>.md`：先写同目录临时文件并 `fsyncSync`，再 `renameSync` 原子替换并计算 SHA-256。
   * @param input 文档 ID 与正文文本。
   * @returns 落盘后的相对路径、真实路径、SHA-256 摘要与字节长度。
   */
  writeDocAtomicSync(input: WriteMarkdownDocInput): MarkdownWriteResult {
    const safeResolution = this.resolveSafeDocPath({
      docId: input.docId,
      ensureDir: true,
    });
    const digest = computeMarkdownSha256(input.content);
    const tempFileName = `.${safeResolution.docId}.md.tmp.${String(process.pid)}.${crypto.randomUUID()}`;
    const tempFilePath = path.join(safeResolution.docsRootReal, tempFileName);

    let fileDescriptor: number | undefined;
    try {
      fileDescriptor = fs.openSync(tempFilePath, 'wx', 0o600);
      let writtenOffset = 0;
      while (writtenOffset < digest.buffer.byteLength) {
        const bytesWritten = fs.writeSync(
          fileDescriptor,
          digest.buffer,
          writtenOffset,
          digest.buffer.byteLength - writtenOffset,
        );
        if (bytesWritten <= 0) {
          throw new KnowledgeMarkdownStorageError(500, 'MD_WRITE_SHORT', '写入知识库临时正文文件未取得进展');
        }
        writtenOffset += bytesWritten;
      }
      fs.fsyncSync(fileDescriptor);
      fs.closeSync(fileDescriptor);
      fileDescriptor = undefined;

      renameSyncAtomicWithRetry({
        tempPath: tempFilePath,
        targetPath: safeResolution.targetPath,
      });
    } finally {
      if (fileDescriptor !== undefined) {
        try {
          fs.closeSync(fileDescriptor);
        } catch {
          //G 关闭句柄失败时继续清理临时文件。
        }
      }
      if (fs.existsSync(tempFilePath)) {
        fs.rmSync(tempFilePath, { force: true });
      }
    }

    return {
      docId: safeResolution.docId,
      relativePath: safeResolution.relativePath,
      filePath: safeResolution.targetPath,
      sha256: digest.sha256,
      bytes: digest.bytes,
    };
  }

  /**
   * 安全读取 `<dataDir>/knowledge/docs/<docId>.md` 并核验 SHA-256 摘要及符号链接安全边界。
   * @param input 文档主键、可选 DB 指针、期望 SHA-256 及严格抛错开关。
   * @returns 正文文本与核验状态结论。
   */
  readDocVerifiedSync(input: ReadMarkdownDocInput): MarkdownReadResult {
    const safeResolution = this.resolveSafeDocPath({
      docId: input.docId,
      relativePath: input.relativePath,
      ensureDir: false,
    });

    if (!fs.existsSync(safeResolution.targetPath)) {
      if (input.strict === true) {
        throw new KnowledgeMarkdownStorageError(
          404,
          'MD_FILE_MISSING',
          `知识库磁盘正文文件缺失：${safeResolution.relativePath}`,
        );
      }
      return {
        exists: false,
        integrity: 'missing_file',
        content: '',
        actualHash: null,
        bytes: 0,
        filePath: safeResolution.targetPath,
        errorMessage: `磁盘正文文件不存在：${safeResolution.relativePath}`,
      };
    }

    const rawBytes = fs.readFileSync(safeResolution.targetPath);
    const actualHash = crypto.createHash('sha256').update(rawBytes).digest('hex');
    const contentText = rawBytes.toString('utf8');

    if (input.expectedHash !== undefined && input.expectedHash.trim().length > 0) {
      const normalizedExpected = input.expectedHash.trim().toLowerCase();
      if (normalizedExpected !== actualHash) {
        if (input.strict === true) {
          throw new KnowledgeMarkdownStorageError(
            409,
            'CONTENT_INTEGRITY_MISMATCH',
            `知识库磁盘正文 SHA-256 校验失败（预期 ${normalizedExpected}，实际 ${actualHash}）`,
          );
        }
        return {
          exists: true,
          integrity: 'hash_mismatch',
          content: contentText,
          actualHash,
          bytes: rawBytes.byteLength,
          filePath: safeResolution.targetPath,
          errorMessage: `SHA-256 摘要不匹配（预期 ${normalizedExpected}，实际 ${actualHash}）`,
        };
      }
    }

    return {
      exists: true,
      integrity: 'verified',
      content: contentText,
      actualHash,
      bytes: rawBytes.byteLength,
      filePath: safeResolution.targetPath,
    };
  }

  /**
   * 安全删除 `<dataDir>/knowledge/docs/<docId>.md` 及其遗留临时文件（仅在通过 SEC-03 校验后删除）。
   * @param input 文档主键及可选相对路径指针。
   * @returns 是否真实移除了物理 `.md` 文件。
   */
  deleteDocSync(input: DeleteMarkdownDocInput): boolean {
    const safeResolution = this.resolveSafeDocPath({
      docId: input.docId,
      relativePath: input.relativePath,
      ensureDir: false,
    });
    if (!fs.existsSync(safeResolution.targetPath)) return false;

    fs.rmSync(safeResolution.targetPath, { force: true });
    return true;
  }

  /**
   * 扫描并清理 `docs/` 目录中因异常中断残留的 `.tmp.` 临时文件（绝不触碰正常 `.md` 正文）。
   * @returns 已清理的临时文件文件名数组。
   */
  cleanupOrphanTempFilesSync(): string[] {
    if (!fs.existsSync(this.docsDir)) return [];

    if (fs.lstatSync(this.docsDir).isSymbolicLink()) {
      throw new security.SecurityError('SEC-03', 403, '禁止知识库正文目录 docs/ 使用符号链接（SEC-03）');
    }

    const cleanedFiles: string[] = [];
    const dirEntries = fs.readdirSync(this.docsDir, { withFileTypes: true });
    for (const dirEntry of dirEntries) {
      if (!dirEntry.isFile()) {
        continue;
      }
      if (!dirEntry.name.includes('.md.tmp.')) {
        continue;
      }
      const orphanPath = path.join(this.docsDir, dirEntry.name);
      fs.rmSync(orphanPath, { force: true });
      cleanedFiles.push(dirEntry.name);
    }
    return cleanedFiles;
  }
}
