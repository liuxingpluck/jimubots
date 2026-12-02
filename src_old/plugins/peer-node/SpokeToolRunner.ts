/**
 * 友机端（Spoke）受控本地工具执行器（严格沙箱隔离于友机授权工作区与独立记忆/知识库目录）：
 * 支持 exact 8 项工具：
 * 1. `list_dir` / `read_file` / `write_file` / `edit_file`：强制 `realpath` + 防目录穿越与符号链接逃逸（SEC-03）；
 * 2. `run_command`：锁定 `cwd = realWorkspaceRoot`、15s 默认 / 60s 上限超时、32KB 输出截断、拒绝破坏性宿主机逃逸指令；
 * 3. `memory_search` / `memory_save`：优先接入 Spoke 独立作用域 `ctx.memory`，离线/无 DB 时安全降级本地 JSONL + `memory/*.md`；
 * 4. `kb_search`：只读检索 `<dataDir>/knowledge/`（及节点 `skills/*.md`）本地 Markdown 文件，返回脱敏片段。
 */
import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as cordis from 'cordis';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as scaffoldMod from './ContextScaffold.ts';
import * as typesMod from './Types.ts';
import type { PeerToolName } from './Types.ts';

/** 读写单文件硬体积上限（2 MiB）。 */
const MAX_SPOKE_FILE_BYTES = 2 * 1024 * 1024;

/** 读文件单次返回文本字节上限（64 KiB）。 */
const MAX_READ_OUTPUT_BYTES = 64 * 1024;

/** 命令执行合并输出字节上限（32 KiB）。 */
const MAX_CMD_OUTPUT_BYTES = 32 * 1024;

/** `run_command` 默认超时（15 秒）。 */
const DEFAULT_CMD_TIMEOUT_MS = 15_000;

/** `run_command` 最小允许超时（500 毫秒）。 */
const MIN_CMD_TIMEOUT_MS = 500;

/** `run_command` 最大允许超时（60 秒）。 */
const MAX_CMD_TIMEOUT_MS = 60_000;

/** 列目录默认返回条目上限。 */
const DEFAULT_DIR_ENTRIES = 200;

/** 列目录硬上限条目数。 */
const MAX_DIR_ENTRIES = 500;

/** Spoke 本地并发工具执行上限（P1-8）。 */
const MAX_CONCURRENT_TOOLS = 2;

/** 知识库与记忆目录扫描硬上限：最大递归深度、最大文件数、最大总读取字节（32 MiB）。 */
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_FILES = 2000;
const MAX_SCAN_TOTAL_BYTES = 32 * 1024 * 1024;

/** 检测二进制文件的空字节探查长度。 */
const BINARY_PROBE_BYTES = 8192;

/** 目录扫描默认跳过的噪音文件夹。 */
const IGNORED_DIRS = new Set(['.git', 'node_modules']);

/** `run_command` 允许传递给子进程的脱敏白名单环境变量名集合（绝不透传 Hub/Spoke 令牌）。 */
const SAFE_CHILD_ENV_KEYS = [
  'PATH',
  'Path',
  'SystemRoot',
  'ComSpec',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'TERM',
  'NODE_ENV',
] as const;

/** `run_command` 严格允许的只读/非解释器可执行文件白名单（shell: false）。 */
const SAFE_RUN_ALLOWLIST: Readonly<Record<string, { readonly maxArgs: number }>> = {
  git: { maxArgs: 8 },
  rg: { maxArgs: 8 },
  ls: { maxArgs: 6 },
};

/** 明确拒绝的 Shell 与脚本解释器名称集合（防止任何绕过白名单）。 */
const BLOCKED_SHELL_OR_INTERPRETER_BINS = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'ash',
  'cmd',
  'powershell',
  'pwsh',
  'node',
  'bun',
  'deno',
  'python',
  'python3',
  'perl',
  'ruby',
  'php',
  'lua',
  'awk',
  'gawk',
  'env',
  'xargs',
  'find',
  'sed',
]);

/** `git` 允许的只读子命令集合（严格白名单：仅 status / log / diff / branch / rev-parse / ls-files）。 */
const SAFE_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'branch',
  'rev-parse',
  'ls-files',
]);

/** 执行 `git` 时强制前置注入的非交互安全配置参数（禁用分页器、fsmonitor、外部 diff 与 ssh）。 */
const HARDENED_GIT_PREFIX_ARGS: readonly string[] = [
  '-c',
  'core.pager=cat',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'diff.external=',
  '-c',
  'core.sshCommand=false',
];

/** 按 `git` 子命令拆分的只读安全标志白名单（未显式允许的标志一律拒绝）。 */
const SAFE_GIT_FLAGS_BY_SUBCOMMAND: Readonly<Record<string, ReadonlySet<string>>> = {
  status: new Set([
    '-s',
    '--short',
    '-b',
    '--branch',
    '--porcelain',
    '--porcelain=v1',
    '--porcelain=v2',
    '-v',
    '--verbose',
    '--ignored',
    '--no-renames',
    '--untracked-files=no',
    '--untracked-files=normal',
    '--untracked-files=all',
    '-uno',
    '-unormal',
    '-uall',
    '--',
  ]),
  log: new Set([
    '--oneline',
    '--graph',
    '--decorate',
    '--stat',
    '--numstat',
    '--shortstat',
    '--name-only',
    '--name-status',
    '--abbrev-commit',
    '--no-merges',
    '--merges',
    '--first-parent',
    '--all',
    '--reverse',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '-n',
    '--max-count',
    '--',
  ]),
  diff: new Set([
    '--cached',
    '--staged',
    '--stat',
    '--numstat',
    '--shortstat',
    '--summary',
    '--name-only',
    '--name-status',
    '--check',
    '-w',
    '--ignore-all-space',
    '-b',
    '--ignore-space-change',
    '--ignore-blank-lines',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--word-diff',
    '-p',
    '--patch',
    '--',
  ]),
  branch: new Set([
    '-a',
    '--all',
    '-r',
    '--remotes',
    '-v',
    '-vv',
    '--verbose',
    '--show-current',
    '--list',
    '--no-color',
    '--abbrev',
  ]),
  'rev-parse': new Set([
    '--short',
    '--abbrev-ref',
    '--verify',
    '-q',
    '--quiet',
    '--is-inside-work-tree',
    '--show-prefix',
    '--symbolic',
    '--symbolic-full-name',
  ]),
  'ls-files': new Set([
    '-c',
    '--cached',
    '-m',
    '--modified',
    '-d',
    '--deleted',
    '-o',
    '--others',
    '-i',
    '--ignored',
    '-s',
    '--stage',
    '-u',
    '--unmerged',
    '-k',
    '--killed',
    '--exclude-standard',
    '--full-name',
    '--',
  ]),
};

/** `rg` 禁止的高危长参数集合（含命令预处理、跟随软链、解压检索、绕过忽略与外部模式文件）。 */
const BLOCKED_RG_LONG_FLAGS = new Set([
  '--pre',
  '--pre-glob',
  '--hostname-bin',
  '--follow',
  '--search-zip',
  '--no-ignore',
  '--no-ignore-vcs',
  '--no-ignore-dot',
  '--no-ignore-global',
  '--no-ignore-parent',
  '--no-ignore-files',
  '--hidden',
  '--unrestricted',
  '--file',
  '--glob',
  '--iglob',
  '--pcre2',
  '--ignore-file',
]);

/** `rg` 禁止出现在任何短参数簇中的字符集合（z/L/u/f/g/P 及 `.` 隐藏文件别名）。 */
const BLOCKED_RG_SHORT_FLAG_CHARS_RE = /[zLufgP.]/u;

/** 禁止的 Shell 链路拼接、重定向与变量展开元字符。 */
const FORBIDDEN_RUN_METACHARS_RE = /[\0\r\n$`%;|&><(){}]/u;

/** 拒绝作为文件操作目标的 Windows 保留设备名正则（P2-1）。 */
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/iu;

/** 禁止经由文件工具读写的敏感配置/密钥文件名后缀或前缀（P1-7）。 */
const SENSITIVE_KEY_FILE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'] as const;

/** fallback 本地记忆 JSONL 单条结构。 */
interface FallbackMemoryRecord {
  readonly docId: string;              /** 记忆主键 ID */
  readonly scope: string;              /** Spoke 隔离域标识 */
  readonly title: string;              /** 记忆标题 */
  readonly content: string;            /** 脱敏后正文内容 */
  readonly tags: readonly string[];    /** 标签列表 */
  readonly createdAt: number;          /** 写入毫秒时间戳 */
  readonly updatedAt: number;          /** 更新毫秒时间戳 */
}

/** `run_command` 底层子进程派生函数签名（默认使用 `child_process.spawn`，测试可注入）。 */
export type SpokeCommandSpawnFn = (
  command: string,
  args: readonly string[],
  options: childProcess.SpawnOptions,
) => childProcess.ChildProcess;

/** 构造 `SpokeToolRunner` 入参对象（遵循 `#783`）。 */
export interface SpokeToolRunnerOptions {
  readonly ctx: cordis.Context;                       /** Cordis 运行时上下文 */
  readonly nodeId?: string;                           /** 可选当前 Spoke 节点 ID */
  readonly workspaceRoot?: string;                    /** 可选显式覆盖的授权工作区路径 */
  readonly contextDir?: string;                       /** 可选 3 目录连续性根目录 */
  readonly kbDirs?: readonly string[];                /** 可选限定的知识库检索子目录 */
  readonly spawnCommandImpl?: SpokeCommandSpawnFn;    /** 可选子进程派生桩（测试用） */
}

/** 执行单次友机本地工具入参对象（遵循 `#783`）。 */
export interface ExecuteSpokeToolInput {
  readonly tool: PeerToolName;               /** 待执行的工具名称 */
  readonly args: Record<string, unknown>;    /** 工具参数对象 */
  readonly timeoutMs?: number;               /** 可选超时毫秒数 */
  readonly callId?: string;                  /** 可选上层调用追踪 ID（用于并发追踪与单次取消） */
}

/** 单次工具执行结果输出对象。 */
export interface SpokeToolExecutionOutput {
  readonly ok: boolean;            /** 执行是否成功 */
  readonly output: string;         /** JSON 或文本输出结果 */
  readonly error?: string;         /** 失败时错误摘要 */
  readonly durationMs: number;     /** 实际耗时毫秒数 */
  readonly truncated?: boolean;    /** 输出是否发生截断 */
}

/**
 * 判断路径文本中是否包含 `.git` 目录或文件段（不区分大小写，拦截 `core.fsmonitor` 与钩子植入）。
 * @param targetPath 待检路径文本。
 * @returns 任意路径段命中 `.git` 返回 true。
 */
function hasGitPathSegment(targetPath: string): boolean {
  const segments = targetPath.split(/[\\/]/u);
  for (const seg of segments) {
    const normalized = seg.trim().replace(/[. ]+$/u, '').toLowerCase();
    if (normalized === '.git') return true;
  }
  return false;
}

/**
 * 判断 `git` 非标志参数（含 `ref:path` 语法）是否指向受禁止的敏感配置文件或密钥文件。
 * @param rawArg 原始命令行参数。
 * @returns 命中敏感文件名返回 true。
 */
function isSensitiveGitRefOrPath(rawArg: string): boolean {
  if (isSensitiveBasename(rawArg)) return true;

  const colonIdx = rawArg.indexOf(':');
  if (colonIdx >= 0) {
    const tail = rawArg.slice(colonIdx + 1);
    if (tail.length > 0 && isSensitiveBasename(tail)) return true;
  }
  return false;
}

/**
 * 判断路径或文件名是否命中禁止读写的敏感配置文件/私钥/凭证模式（P1-7）。
 * @param targetPath 相对路径或文件名。
 * @returns 命中敏感文件名返回 true。
 */
function isSensitiveBasename(targetPath: string): boolean {
  const base = path.basename(targetPath).toLowerCase();
  if (base.startsWith('config.yaml') || base.startsWith('config.yml')) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base.startsWith('id_')) return true;
  if (base === '.npmrc' || base === '.netrc' || base === 'credentials.json') return true;

  return SENSITIVE_KEY_FILE_EXTENSIONS.some((ext) => base.endsWith(ext));
}

/**
 * 归一化路径用于平台一致的父子包含判定（Windows 忽略盘符与文件名大小写）。
 * @param rawPath 待归一化路径。
 * @returns 归一化绝对路径文本。
 */
function normalizePathForCompare(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  if (process.platform === 'win32') return resolved.toLowerCase();

  return resolved;
}

/**
 * 判断 `child` 是否等于或位于 `parent` 目录内部。
 * @param parent 父级目录路径。
 * @param child 子路径。
 * @returns 包含或相等返回 true。
 */
function isSameOrInsidePath(parent: string, child: string): boolean {
  const normParent = normalizePathForCompare(parent);
  const normChild = normalizePathForCompare(child);
  const rel = path.relative(normParent, normChild);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 解析尚不存在路径的物理真实位置（若存在则 direct realpath，否则沿首个现存祖先解析后再拼接尾段）。
 * @param targetPath 待解析路径。
 * @returns 物理规范化绝对路径。
 */
function resolvePathThroughExistingAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) return fs.realpathSync(resolved);

  const tailSegments: string[] = [];
  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return resolved;

    tailSegments.unshift(path.basename(probe));
    probe = parent;
  }
  const realBase = fs.realpathSync(probe);
  return path.join(realBase, ...tailSegments);
}

/**
 * 校验相对路径沿途各现有目录段均不得包含符号链接，防 check-then-use 竞态替换越狱（P2-1）。
 * @param realRoot 工作区 `realpath`。
 * @param safeRelPath 已校验相对路径。
 */
function assertNoSymlinkInRelativeSegments(realRoot: string, safeRelPath: string): void {
  const segments = safeRelPath.split(/[\\/]/u).filter((s) => s.length > 0 && s !== '.');
  let cursor = realRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (!fs.existsSync(cursor)) {
      try {
        const lstat = fs.lstatSync(cursor);
        if (lstat.isSymbolicLink()) {
          throw new security.SecurityError('SEC-03', 403, `禁止通过悬空符号链接访问或写入：${safeRelPath}`);
        }
      } catch (err: unknown) {
        if (err instanceof security.SecurityError) {
          throw err;
        }
        break;
      }
      break;
    }
    const st = fs.lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new security.SecurityError('SEC-03', 403, `禁止路径中存在符号链接段：${safeRelPath}`);
    }
  }
}

/**
 * 清洗工具相对路径文本并拦截绝对路径、盘符、空字节、Windows 保留设备名/ADS 与 `..` 目录穿越（SEC-03）。
 * @param rawPath 原始用户输入路径。
 * @param allowDot 是否允许表示根目录的 `.` 或空串。
 * @returns 校验通过的规范相对路径。
 */
function assertSafeRelativeInput(rawPath: unknown, allowDot: boolean): string {
  if (rawPath === undefined || rawPath === null) {
    if (allowDot) return '.';

    throw new security.SecurityError('SEC-03', 400, 'path 必须为非空相对路径');
  }
  if (typeof rawPath !== 'string') {
    throw new security.SecurityError('SEC-03', 400, 'path 必须为字符串');
  }

  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    if (allowDot) return '.';

    throw new security.SecurityError('SEC-03', 400, 'path 不能为空');
  }
  if (trimmed.includes('\0')) {
    throw new security.SecurityError('SEC-03', 403, 'path 禁止包含空字节');
  }
  const hasAbsolutePrefix =
    /^[A-Za-z]:/u.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || path.isAbsolute(trimmed);
  if (hasAbsolutePrefix) {
    throw new security.SecurityError('SEC-03', 403, `禁止传入绝对路径、盘符或根路径：${trimmed}`);
  }
  if (trimmed.includes(':')) {
    throw new security.SecurityError('SEC-03', 403, `禁止传入带冒号的 ADS 流路径：${trimmed}`);
  }
  const segments = trimmed.split(/[\\/]/u);
  if (segments.includes('..')) {
    throw new security.SecurityError('SEC-03', 403, `禁止路径穿越段 \`..\`：${trimmed}`);
  }
  if (WINDOWS_RESERVED_DEVICE_RE.test(path.basename(trimmed))) {
    throw new security.SecurityError('SEC-03', 403, `禁止访问 Windows 保留设备名：${trimmed}`);
  }
  return trimmed;
}

/**
 * 核验物理真实路径是否严格处于 `realRoot` 目录之内（防符号链接越狱）。
 * @param realRoot 工作区或知识库根目录真实路径。
 * @param realCandidate 目标文件或目录真实路径。
 * @param labelForErr 出错时显示的相对路径文本。
 */
function assertContainedRealPath(realRoot: string, realCandidate: string, labelForErr: string): void {
  if (!isSameOrInsidePath(realRoot, realCandidate)) {
    throw new security.SecurityError('SEC-03', 403, `符号链接或真实路径越出授权目录边界：${labelForErr}`);
  }
}

/**
 * 使用只读不跟随符号链接与非阻塞标志打开文件，校验普通文件、无硬链接越界及体积上限并读取字节。
 * @param filePath 目标文件绝对路径。
 * @param maxBytes 允许读取最大字节数。
 * @param labelForErr 报错展示相对路径。
 * @returns 读取的文件字节缓冲及原始文件字节总数。
 */
function openAndReadBoundedFile(
  filePath: string,
  maxBytes: number,
  labelForErr: string,
): { readonly buf: Buffer; readonly totalSize: number } {
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new typesMod.PeerNodeError(400, 'NOT_A_FILE', `目标路径不是普通文件：${labelForErr}`);
    }
    if (st.nlink > 1) {
      throw new security.SecurityError('SEC-03', 403, `拒绝读取存在多硬链接的文件（防越界硬链接）：${labelForErr}`);
    }
    if (st.size > maxBytes) {
      throw new typesMod.PeerNodeError(413, 'FILE_TOO_LARGE', `文件超出体积读取限制：${labelForErr}`);
    }

    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) {
        break;
      }
      offset += n;
    }
    return { buf: buf.subarray(0, offset), totalSize: st.size };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        //G 忽略文件描述符关闭异常。
      }
    }
  }
}

/**
 * 将简单的单行命令文本严格切分为 `[bin, ...argv]`，禁止任何 Shell 链路符或未闭合引号。
 * @param command 原始命令字符串。
 * @returns 拆解后的令牌列表。
 */
function parseStrictCommandTokens(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoteChar: '"' | "'" | undefined;
  let hasToken = false;

  for (let idx = 0; idx < command.length; idx += 1) {
    const ch = command[idx];
    if (quoteChar !== undefined) {
      if (ch === quoteChar) {
        quoteChar = undefined;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quoteChar !== undefined) {
    throw new security.SecurityError('SEC-04', 400, 'run_command 命令存在未闭合引号');
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * 校验 `git log` 子命令的标志与参数，仅放行只读安全选项并禁止外部 diff/textconv 与敏感路径。
 * @param rest `git log` 之后的剩余参数数组。
 */
function validateGitLogArgs(rest: readonly string[]): void {
  const allowedFlags = SAFE_GIT_FLAGS_BY_SUBCOMMAND.log;
  for (let idx = 0; idx < rest.length; idx += 1) {
    const arg = rest[idx];
    if (arg === '-n' || arg === '--max-count') {
      const countVal = rest[idx + 1];
      if (countVal === undefined || !/^\d{1,4}$/u.test(countVal)) {
        throw new security.SecurityError('SEC-04', 403, `run_command git log 计数参数非法：${arg}`);
      }
      idx += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      const isAllowedDynamicFlag =
        allowedFlags.has(arg)
        || /^-\d{1,4}$/u.test(arg)
        || /^-n\d{1,4}$/u.test(arg)
        || /^--max-count=\d{1,4}$/u.test(arg)
        || /^--date=(?:short|iso|iso-strict|relative|local|default)$/u.test(arg)
        || /^--(?:pretty|format)=(?:oneline|short|medium|full|fuller|reference)$/u.test(arg);
      if (!isAllowedDynamicFlag) {
        throw new security.SecurityError('SEC-04', 403, `run_command 禁止未授权 git log 参数：${arg}`);
      }
      continue;
    }
    if (isSensitiveGitRefOrPath(arg)) {
      throw new security.SecurityError('SEC-04', 403, `run_command 禁止访问敏感配置文件：${arg}`);
    }
  }
}

/**
 * 按子命令白名单与逐子命令标志白名单严格校验 `git` 参数列表，并拒绝敏感引用路径。
 * @param argv 传入 `git` 的参数数组。
 */
function validateGitSubcommandArgs(argv: readonly string[]): void {
  if (argv.length === 1 && argv[0] === '--version') return;

  const subCmd = argv[0] ?? '';
  if (!SAFE_GIT_SUBCOMMANDS.has(subCmd)) {
    throw new security.SecurityError('SEC-04', 403, `run_command 仅允许只读 git 子命令：${subCmd || '(empty)'}`);
  }

  const rest = argv.slice(1);
  if (subCmd === 'log') {
    validateGitLogArgs(rest);
    return;
  }

  const allowedFlags = SAFE_GIT_FLAGS_BY_SUBCOMMAND[subCmd];
  if (allowedFlags === undefined) {
    throw new security.SecurityError('SEC-04', 403, `run_command 仅允许只读 git 子命令：${subCmd}`);
  }

  for (const arg of rest) {
    if (arg.startsWith('-')) {
      const isAllowedDiffFlag =
        subCmd === 'diff' && (/^-U\d{1,2}$/u.test(arg) || /^--unified=\d{1,2}$/u.test(arg));
      const isAllowedRevParseFlag = subCmd === 'rev-parse' && /^--short=\d{1,2}$/u.test(arg);
      if (!allowedFlags.has(arg) && !isAllowedDiffFlag && !isAllowedRevParseFlag) {
        throw new security.SecurityError('SEC-04', 403, `run_command 禁止未授权 git 参数：${arg}`);
      }
      continue;
    }
    if (subCmd === 'branch') {
      throw new security.SecurityError('SEC-04', 403, `run_command 禁止 git branch 创建或修改分支：${arg}`);
    }
    if (isSensitiveGitRefOrPath(arg)) {
      throw new security.SecurityError('SEC-04', 403, `run_command 禁止访问敏感配置文件：${arg}`);
    }
  }
}

/**
 * 校验 `rg` 参数列表：拒绝任何含 `z`/`L`/`u`/`f`/`g`/`P`/`.` 的短参数簇以及高危长参数。
 * @param argv 传入 `rg` 的参数数组。
 */
function validateRgCommandArgs(argv: readonly string[]): void {
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      let flagName = arg.toLowerCase();
      if (eqIdx >= 0) {
        flagName = arg.slice(0, eqIdx).toLowerCase();
      }
      if (BLOCKED_RG_LONG_FLAGS.has(flagName)) {
        throw new security.SecurityError('SEC-04', 403, `run_command 禁止高危 rg 参数：${arg}`);
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1 && BLOCKED_RG_SHORT_FLAG_CHARS_RE.test(arg.slice(1))) {
      throw new security.SecurityError('SEC-04', 403, `run_command 禁止高危 rg 短参数簇：${arg}`);
    }
  }
}

/**
 * 校验并提取 `run_command` 的 `(bin, argv)`：强制白名单、禁用解释器/Shell 及危险参数。
 * @param args 工具入参对象。
 * @returns 规范化后的可执行文件名与参数数组。
 */
function parseAndValidateRunCommand(args: Record<string, unknown>): {
  readonly bin: string;                /** 白名单可执行文件名 */
  readonly argv: readonly string[];    /** 已校验的参数列表 */
} {
  if (args.bin !== undefined && args.command !== undefined) {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'run_command 不得同时传入 bin 与 command');
  }

  let bin = '';
  let argv: string[] = [];
  if (typeof args.bin === 'string') {
    bin = args.bin.trim();
    if (args.argv !== undefined) {
      if (!Array.isArray(args.argv) || args.argv.some((item) => typeof item !== 'string')) {
        throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'run_command 的 argv 必须为字符串数组');
      }
      argv = [...(args.argv as string[])];
    }
  }
  if (args.bin === undefined) {
    if (typeof args.command !== 'string' || args.command.trim().length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'run_command 必须提供 bin 或非空 command');
    }
    const rawCmd = args.command.trim();
    if (rawCmd.length > 2000 || FORBIDDEN_RUN_METACHARS_RE.test(rawCmd)) {
      throw new security.SecurityError('SEC-04', 403, 'run_command 禁止换行、空字节、管道、重定向或变量展开元字符');
    }
    const tokens = parseStrictCommandTokens(rawCmd);
    if (tokens.length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'run_command 命令不能为空');
    }
    bin = tokens[0];
    argv = tokens.slice(1);
  }

  if (bin.length === 0 || /[/\\:\s\0]/u.test(bin) || bin.startsWith('.')) {
    throw new security.SecurityError('SEC-04', 403, `run_command 禁止带路径或非法可执行文件名：${bin}`);
  }
  const lowerBin = bin.toLowerCase();
  const baseBin = lowerBin.replace(/\.(?:exe|bat|cmd|ps1|vbs|js|com|scr)$/u, '');
  if (/\.(?:bat|cmd|ps1|vbs|js|mjs|ts|com|scr)$/u.test(lowerBin) || BLOCKED_SHELL_OR_INTERPRETER_BINS.has(baseBin)) {
    throw new security.SecurityError('SEC-04', 403, `run_command 严格禁止 Shell 或脚本解释器：${bin}`);
  }
  const allowSpec = SAFE_RUN_ALLOWLIST[lowerBin];
  if (allowSpec === undefined) {
    throw new security.SecurityError('SEC-04', 403, `run_command 仅允许安全白名单可执行文件：${bin}`);
  }
  if (argv.length > allowSpec.maxArgs) {
    throw new security.SecurityError('SEC-04', 403, `run_command 参数个数超出上限（${String(allowSpec.maxArgs)}）`);
  }

  for (const arg of argv) {
    if (arg.length > 512 || FORBIDDEN_RUN_METACHARS_RE.test(arg)) {
      throw new security.SecurityError('SEC-04', 403, 'run_command 参数包含非法字符或超长内容');
    }
    const isAbsArg =
      path.isAbsolute(arg)
      || /^[A-Za-z]:/u.test(arg)
      || arg.startsWith('/')
      || arg.startsWith('\\')
      || arg.startsWith('~');
    if (isAbsArg) {
      throw new security.SecurityError('SEC-04', 403, `run_command 禁止绝对路径参数：${arg}`);
    }
    if (arg.split(/[\\/]/u).includes('..')) {
      throw new security.SecurityError('SEC-04', 403, `run_command 禁止目录穿越参数：${arg}`);
    }
    if (isSensitiveBasename(arg)) {
      throw new security.SecurityError('SEC-04', 403, `run_command 禁止访问敏感配置文件：${arg}`);
    }
  }

  let finalArgv = argv;
  if (lowerBin === 'git') {
    validateGitSubcommandArgs(argv);
    const subCmd = argv[0] ?? '';
    if (subCmd === 'diff' || subCmd === 'log') {
      finalArgv = [...HARDENED_GIT_PREFIX_ARGS, subCmd, '--no-ext-diff', '--no-textconv', ...argv.slice(1)];
    }
    if (subCmd !== 'diff' && subCmd !== 'log') {
      finalArgv = [...HARDENED_GIT_PREFIX_ARGS, ...argv];
    }
  }

  if (lowerBin === 'rg') {
    validateRgCommandArgs(argv);
  }

  return { bin: lowerBin, argv: finalArgv };
}

/**
 * 仅从系统 `PATH`（跳过当前工作区与 JimuBots 数据目录）定位可执行二进制，
 * 在 Windows 下拒绝 `.bat`/`.cmd` 等隐式调起 `cmd.exe` 的脚本包装文件。
 * @param bin 已通过白名单校验的可执行文件名。
 * @param realCwd 当前工作区真实目录。
 * @param realDataDir JimuBots 数据目录真实路径。
 * @returns 可直接 `shell: false` 启动的可执行文件绝对路径，未找到返回 undefined。
 */
function resolveExecutableOnSafePath(bin: string, realCwd: string, realDataDir: string): string | undefined {
  const rawPathEnv = process.env.PATH ?? process.env.Path ?? '';
  const pathEntries = rawPathEnv.split(path.delimiter).filter((entry) => entry.trim().length > 0);
  const isWin = process.platform === 'win32';
  const candidateNames = [bin];
  if (isWin) {
    candidateNames[0] = `${bin}.exe`;
  }

  for (const rawDir of pathEntries) {
    const cleanDir = rawDir.trim();
    if (cleanDir === '.' || !path.isAbsolute(cleanDir)) {
      continue;
    }
    if (isSameOrInsidePath(realCwd, cleanDir) || isSameOrInsidePath(realDataDir, cleanDir)) {
      continue;
    }
    for (const fileName of candidateNames) {
      const fullPath = path.join(cleanDir, fileName);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) {
          continue;
        }
        if (!isWin && (st.mode & 0o111) === 0) {
          continue;
        }
        return fullPath;
      } catch {
        //G 跳过不可访问 PATH 条目。
      }
    }
  }
  return undefined;
}

/**
 * 从环境变量抽取极简安全子集，防止子进程读取父进程中的任意敏感凭证。
 * @returns 清洗后的只读环境变量字典。
 */
function buildSanitizedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  let gitConfigGlobal = '/dev/null';
  if (process.platform === 'win32') {
    gitConfigGlobal = 'NUL';
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = gitConfigGlobal;
  return env;
}

/**
 * 强杀超时或被中止的子进程及进程树，杜绝 Windows/POSIX 孤儿进程残留。
 * @param child 已启动的子进程句柄。
 */
function terminateChildTree(child: childProcess.ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    child.kill('SIGKILL');
    return;
  }
  if (process.platform === 'win32') {
    try {
      const killer = childProcess.spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => undefined);
      killer.unref();
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      //G 进程可能已先一步自然退出。
    }
  }
}

/**
 * 按小写关键词对文本切词并统计命中频次及构造上下文摘要片段。
 * @param text Markdown 文件全文。
 * @param queryLower 小写搜索关键词。
 * @param terms 拆词后的关键词数组。
 * @returns 命中分值与摘要文本，未命中返回 undefined。
 */
function scoreAndSnippetMarkdown(
  text: string,
  queryLower: string,
  terms: readonly string[],
): { readonly score: number; readonly snippet: string } | undefined {
  const lower = text.toLowerCase();
  const exactIdx = lower.indexOf(queryLower);
  let score = 0;
  let firstMatchIdx = exactIdx;

  if (exactIdx >= 0) {
    score += 10;
  }
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0) {
      score += 3;
      if (firstMatchIdx < 0 || idx < firstMatchIdx) {
        firstMatchIdx = idx;
      }
    }
  }
  if (score === 0 || firstMatchIdx < 0) return undefined;

  const start = Math.max(0, firstMatchIdx - 80);
  const end = Math.min(text.length, firstMatchIdx + 160);
  let prefix = '';
  if (start > 0) {
    prefix = '...';
  }
  let suffix = '';
  if (end < text.length) {
    suffix = '...';
  }
  const snippet = `${prefix}${text.slice(start, end).replace(/\s+/gu, ' ').trim()}${suffix}`;
  return { score, snippet: security.maskInlineSecrets(snippet) };
}

/**
 * Spoke 本地 8 工具受控执行器：全部工具调用在本地安全边界内运行，与 Hub 记忆/知识库物理隔离。
 */
export class SpokeToolRunner {
  private readonly ctx: cordis.Context;                                  /** Cordis 运行时上下文 */
  private nodeId: string;                                                /** 当前节点 ID（决定独立隔离作用域） */
  private configuredWorkspaceRoot: string | undefined;                   /** 显式配置的覆盖工作区路径 */
  private configuredContextDir: string | undefined;                      /** 显式配置的 3 目录连续性目录 */
  private configuredKbDirs: readonly string[] | undefined;               /** 可选局部策略限定的知识库检索目录 */
  private readonly spawnCommandImpl: SpokeCommandSpawnFn | undefined;    /** 可选子进程派生桩 */
  private readonly inflight = new Map<string, AbortController>();        /** 正在执行中的工具调用取消控制器表 */
  private activeCount = 0;                                               /** 当前并发执行工具计数 */

  /**
   * 构造 Spoke 本地工具执行器。
   * @param options 包含 Cordis 上下文与可选节点/工作区路径的配置入参。
   */
  constructor(options: SpokeToolRunnerOptions) {
    this.ctx = options.ctx;
    this.nodeId = options.nodeId?.trim() || 'local';
    this.configuredWorkspaceRoot = options.workspaceRoot?.trim() || undefined;
    this.configuredContextDir = options.contextDir?.trim() || undefined;
    this.configuredKbDirs = options.kbDirs;
    this.spawnCommandImpl = options.spawnCommandImpl;
  }

  /**
   * 热更新当前 Spoke 的节点 ID、覆盖工作区或连续性目录路径（配置重载后无缝生效）。
   * @param next 包含新节点信息的可选字段对象。
   */
  updateTarget(next: {
    readonly nodeId?: string;               /** 新节点 ID */
    readonly workspaceRoot?: string;        /** 新工作区目录路径 */
    readonly contextDir?: string;           /** 新连续性目录路径 */
    readonly kbDirs?: readonly string[];    /** 可选限定的知识库检索子目录 */
  }): void {
    if (next.nodeId !== undefined && next.nodeId.trim().length > 0) {
      this.nodeId = next.nodeId.trim();
    }
    if (next.workspaceRoot !== undefined) {
      this.configuredWorkspaceRoot = next.workspaceRoot.trim() || undefined;
    }
    if (next.contextDir !== undefined) {
      this.configuredContextDir = next.contextDir.trim() || undefined;
    }
    if (next.kbDirs !== undefined) {
      this.configuredKbDirs = next.kbDirs;
    }
  }

  /**
   * 取消指定 `callId` 的本地运行中工具任务（触发子进程树强杀）。
   * @param callId 工具调用追踪 ID。
   * @returns 命中并触发中止返回 true。
   */
  cancel(callId: string): boolean {
    const controller = this.inflight.get(callId);
    if (controller === undefined) return false;

    this.inflight.delete(callId);
    controller.abort();
    return true;
  }

  /**
   * 强行中止当前全部运行中的本地工具调用（WebSocket 断链或停机时调用）。
   */
  abortAll(): void {
    for (const controller of this.inflight.values()) {
      controller.abort();
    }
    this.inflight.clear();
  }

  /**
   * 核验候选工作区路径与 JimuBots 数据目录/配置目录不存在重叠越权（SEC-03 / P1-7）。
   * @param candidateReal 待校验工作区真实路径。
   */
  private assertSafeWorkspaceContainment(candidateReal: string): void {
    const realData = fs.realpathSync(this.ctx.resources.root);
    const realCfgDir = resolvePathThroughExistingAncestor(path.dirname(this.ctx.resources.configPath));
    const wsAllowedUnderData = path.join(realData, 'workspaces');

    for (const guarded of [realData, realCfgDir]) {
      if (isSameOrInsidePath(candidateReal, guarded)) {
        throw new security.SecurityError('SEC-03', 403, '工作区不得包含 JimuBots 数据或配置目录');
      }
    }
    if (isSameOrInsidePath(realData, candidateReal) && !isSameOrInsidePath(wsAllowedUnderData, candidateReal)) {
      throw new security.SecurityError('SEC-03', 403, '数据目录内仅允许 workspaces/ 作为友机工作区');
    }
  }

  /**
   * 解析并确保 Spoke 当前授权工作区根目录存在，返回其真实物理路径（SEC-03）。
   * @returns 授权工作区 `realpath`。
   */
  getWorkspaceRootReal(): string {
    let rawRoot = path.join(this.ctx.resources.root, 'workspaces', 'default');
    if (this.configuredWorkspaceRoot !== undefined) {
      if (path.isAbsolute(this.configuredWorkspaceRoot)) {
        rawRoot = this.configuredWorkspaceRoot;
      }
      if (!path.isAbsolute(this.configuredWorkspaceRoot)) {
        rawRoot = path.resolve(this.ctx.resources.root, this.configuredWorkspaceRoot);
      }
    }
    if (this.configuredWorkspaceRoot === undefined) {
      const cfgWsDefault = this.ctx.resources.config.workspaces.default;
      if (typeof cfgWsDefault === 'string' && cfgWsDefault.trim().length > 0) {
        const candidate = cfgWsDefault.trim();
        rawRoot = path.resolve(this.ctx.resources.root, candidate);
        if (path.isAbsolute(candidate)) {
          rawRoot = candidate;
        }
      }
    }

    const preCheckReal = resolvePathThroughExistingAncestor(rawRoot);
    this.assertSafeWorkspaceContainment(preCheckReal);

    fs.mkdirSync(rawRoot, { recursive: true });
    const realWs = fs.realpathSync(rawRoot);
    this.assertSafeWorkspaceContainment(realWs);
    return realWs;
  }

  /**
   * 解析并确保当前节点独立的 3 目录连续性根目录（`<dataDir>/peers/spoke/<nodeId>/`）。
   * @returns 连续性目录真实路径。
   */
  getContextDirReal(): string {
    const dir = this.configuredContextDir ?? path.join(this.ctx.resources.root, 'peers', 'spoke', this.nodeId);
    scaffoldMod.ensurePeerContextScaffold({
      scope: 'spoke',
      nodeId: this.nodeId,
      nodeDir: dir,
    });
    return fs.realpathSync(dir);
  }

  /**
   * 统一执行单个受控 Spoke 工具（执行并发上限 2、追踪 AbortController、捕获 SEC-03/SEC-04 错误并脱敏）。
   * @param input 工具名、参数与可选超时/调用 ID 配置（`#783` 单对象入参）。
   * @returns 结构化执行结果（含 `ok`、`output`、`error` 与耗时）。
   */
  async execute(input: ExecuteSpokeToolInput): Promise<SpokeToolExecutionOutput> {
    if (this.activeCount >= MAX_CONCURRENT_TOOLS) {
      return {
        ok: false,
        output: '',
        error: 'busy',
        durationMs: 0,
      };
    }

    const startedAt = Date.now();
    const trackId = input.callId ?? `anon_${crypto.randomUUID()}`;
    const controller = new AbortController();
    this.activeCount += 1;
    this.inflight.set(trackId, controller);

    try {
      const result = await this.dispatchTool(input, controller.signal);
      return {
        ok: true,
        output: result.output,
        truncated: result.truncated,
        durationMs: Date.now() - startedAt,
      };
    } catch (err: unknown) {
      let msg = String(err);
      if (err instanceof Error) {
        msg = err.message;
      }
      return {
        ok: false,
        output: '',
        error: security.maskInlineSecrets(msg),
        durationMs: Date.now() - startedAt,
      };
    } finally {
      this.inflight.delete(trackId);
      this.activeCount = Math.max(0, this.activeCount - 1);
    }
  }

  /**
   * 按工具名称白名单分派到对应本地沙箱执行器。
   * @param input 工具名与输入参数。
   * @param signal 本次调用对应的取消信号。
   * @returns 工具字符串输出与截断标记。
   */
  private async dispatchTool(
    input: ExecuteSpokeToolInput,
    signal: AbortSignal,
  ): Promise<{ readonly output: string; readonly truncated?: boolean }> {
    type ToolFn = (
      args: Record<string, unknown>,
      timeoutMs?: number,
    ) => Promise<{ output: string; truncated?: boolean }>;
    const toolHandlers: Readonly<Record<PeerToolName, ToolFn>> = {
      list_dir: async (args) => this.runListDir(args),
      read_file: async (args) => this.runReadFile(args),
      write_file: async (args) => this.runWriteFile(args),
      edit_file: async (args) => this.runEditFile(args),
      run_command: async (args, timeoutMs) => this.runBoundedCommand(args, timeoutMs, signal),
      memory_search: async (args) => this.runMemorySearch(args),
      memory_save: async (args) => this.runMemorySave(args),
      kb_search: async (args) => this.runKbSearch(args),
    };

    const handler = toolHandlers[input.tool];
    if (handler === undefined) {
      throw new typesMod.PeerNodeError(400, 'UNSUPPORTED_TOOL', `不支持的远端工具：${String(input.tool)}`);
    }
    return handler(input.args, input.timeoutMs);
  }

  /**
   * 为尚未存在或待写入的文件解析父目录边界并拒绝符号链接与敏感文件名越界（SEC-03）。
   * @param realRoot 工作区 `realpath`。
   * @param safeRelPath 已通过静态校验的相对路径。
   * @returns 校验通过的规范目标绝对路径。
   */
  private resolveWritableWorkspacePath(realRoot: string, safeRelPath: string): string {
    if (hasGitPathSegment(safeRelPath) || isSensitiveBasename(safeRelPath)) {
      throw new security.SecurityError('SEC-03', 403, `禁止写入受保护 .git 目录或敏感配置文件：${safeRelPath}`);
    }
    assertNoSymlinkInRelativeSegments(realRoot, safeRelPath);

    const resolvedTarget = path.resolve(realRoot, safeRelPath);
    assertContainedRealPath(realRoot, resolvedTarget, safeRelPath);

    try {
      const lstat = fs.lstatSync(resolvedTarget);
      if (lstat.isSymbolicLink()) {
        throw new security.SecurityError('SEC-03', 403, `禁止写入符号链接或悬空符号链接：${safeRelPath}`);
      }
      if (lstat.isFile() && lstat.nlink > 1) {
        throw new security.SecurityError('SEC-03', 403, `禁止写入多硬链接文件：${safeRelPath}`);
      }
      const realTarget = fs.realpathSync(resolvedTarget);
      assertContainedRealPath(realRoot, realTarget, safeRelPath);
      if (hasGitPathSegment(path.relative(realRoot, realTarget)) || isSensitiveBasename(realTarget)) {
        throw new security.SecurityError('SEC-03', 403, `禁止写入受保护 .git 目录或敏感配置文件：${safeRelPath}`);
      }
      return realTarget;
    } catch (err: unknown) {
      if (err instanceof security.SecurityError) {
        throw err;
      }
      //G 目标尚未存在时，检查最近现存祖先目录确保不落入工作区外。
    }

    let probe = path.dirname(resolvedTarget);
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) {
        break;
      }
      probe = parent;
    }
    const realAncestor = fs.realpathSync(probe);
    assertContainedRealPath(realRoot, realAncestor, safeRelPath);
    return resolvedTarget;
  }

  /**
   * 工具 1：`list_dir` 列出授权工作区内指定目录的直属文件与子目录（逐条防符号链接越界）。
   * @param args 包含可选 `path` 与 `maxEntries` 的参数对象。
   * @returns JSON 格式目录清单文本。
   */
  private async runListDir(args: Record<string, unknown>): Promise<{ output: string; truncated?: boolean }> {
    const realRoot = this.getWorkspaceRootReal();
    const safeRel = assertSafeRelativeInput(args.path, true);
    let realDir = realRoot;
    if (safeRel !== '.') {
      realDir = security.resolveSafeWorkspacePath(realRoot, safeRel);
    }

    const stat = fs.statSync(realDir);
    if (!stat.isDirectory()) {
      throw new typesMod.PeerNodeError(400, 'NOT_A_DIRECTORY', `目标不是目录：${safeRel}`);
    }

    let maxEntries = DEFAULT_DIR_ENTRIES;
    if (typeof args.maxEntries === 'number' && Number.isFinite(args.maxEntries) && args.maxEntries >= 1) {
      maxEntries = Math.min(Math.floor(args.maxEntries), MAX_DIR_ENTRIES);
    }

    const dirents = fs.readdirSync(realDir, { withFileTypes: true });
    const entries: Array<{ name: string; type: 'dir' | 'file'; size: number }> = [];
    let truncated = false;

    for (const dirent of dirents) {
      if (IGNORED_DIRS.has(dirent.name) || isSensitiveBasename(dirent.name)) {
        continue;
      }
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      const childAbs = path.join(realDir, dirent.name);
      try {
        const childReal = fs.realpathSync(childAbs);
        assertContainedRealPath(realRoot, childReal, dirent.name);
        const childStat = fs.statSync(childReal);
        let itemType: 'dir' | 'file' = 'file';
        let itemSize = childStat.size;
        if (childStat.isDirectory()) {
          itemType = 'dir';
          itemSize = 0;
        }
        entries.push({ name: dirent.name, type: itemType, size: itemSize });
      } catch {
        //G 越界符号链接或不可读条目静默跳过，绝不泄露宿主机目录信息。
      }
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) {
        if (a.type === 'dir') return -1;

        return 1;
      }
      return a.name.localeCompare(b.name);
    });

    return {
      output: JSON.stringify({ path: safeRel, entries, total: entries.length, truncated }),
      truncated,
    };
  }

  /**
   * 工具 2：`read_file` 安全读取授权工作区文本文件（支持行区间与二进制拦截）。
   * @param args 包含 `path` 与可选 `startLine`/`endLine` 的参数对象。
   * @returns JSON 格式文件内容快照。
   */
  private async runReadFile(args: Record<string, unknown>): Promise<{ output: string; truncated?: boolean }> {
    const realRoot = this.getWorkspaceRootReal();
    const safeRel = assertSafeRelativeInput(args.path, false);
    if (isSensitiveBasename(safeRel)) {
      throw new security.SecurityError('SEC-03', 403, `禁止读取敏感配置文件或私钥：${safeRel}`);
    }
    assertNoSymlinkInRelativeSegments(realRoot, safeRel);
    const realFile = security.resolveSafeWorkspacePath(realRoot, safeRel);
    if (isSensitiveBasename(realFile)) {
      throw new security.SecurityError('SEC-03', 403, `禁止读取敏感配置文件或私钥：${safeRel}`);
    }

    const { buf: rawBuf } = openAndReadBoundedFile(realFile, MAX_SPOKE_FILE_BYTES, safeRel);
    const probeSlice = rawBuf.subarray(0, BINARY_PROBE_BYTES);
    if (probeSlice.includes(0)) {
      throw new typesMod.PeerNodeError(415, 'BINARY_FILE', `检测到二进制文件，拒绝按文本读取：${safeRel}`);
    }

    const fullText = rawBuf.toString('utf8');
    const allLines = fullText.split(/\r?\n/u);
    let startLine = 1;
    let endLine = allLines.length;
    if (typeof args.startLine === 'number' && Number.isFinite(args.startLine) && args.startLine >= 1) {
      startLine = Math.floor(args.startLine);
    }
    if (typeof args.endLine === 'number' && Number.isFinite(args.endLine) && args.endLine >= startLine) {
      endLine = Math.min(allLines.length, Math.floor(args.endLine));
    }

    let sliced = allLines.slice(startLine - 1, endLine).join('\n');
    let truncated = false;
    if (Buffer.byteLength(sliced, 'utf8') > MAX_READ_OUTPUT_BYTES) {
      sliced = Buffer.from(sliced, 'utf8').subarray(0, MAX_READ_OUTPUT_BYTES).toString('utf8');
      truncated = true;
    }

    return {
      output: JSON.stringify({
        path: safeRel,
        content: sliced,
        totalLines: allLines.length,
        startLine,
        endLine,
        truncated,
      }),
      truncated,
    };
  }

  /**
   * 工具 3：`write_file` 在授权工作区内安全原子写入或追加 UTF-8 文本文件。
   * @param args 包含 `path`、`content` 与可选 `mode` 的参数对象。
   * @returns JSON 格式写入结果摘要。
   */
  private async runWriteFile(args: Record<string, unknown>): Promise<{ output: string }> {
    const realRoot = this.getWorkspaceRootReal();
    const safeRel = assertSafeRelativeInput(args.path, false);
    if (typeof args.content !== 'string') {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'write_file 的 content 必须为字符串');
    }

    const byteLen = Buffer.byteLength(args.content, 'utf8');
    if (byteLen > MAX_SPOKE_FILE_BYTES) {
      throw new typesMod.PeerNodeError(413, 'CONTENT_TOO_LARGE', 'write_file 内容超出 2MB 单次写入限制');
    }

    let mode: 'overwrite' | 'append' = 'overwrite';
    if (args.mode === 'append') {
      mode = 'append';
    }
    if (args.mode !== undefined && args.mode !== 'overwrite' && args.mode !== 'append') {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'write_file 的 mode 仅支持 overwrite 或 append');
    }

    const targetAbs = this.resolveWritableWorkspacePath(realRoot, safeRel);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    let nextContent = args.content;
    if (mode === 'append' && fs.existsSync(targetAbs)) {
      const { buf } = openAndReadBoundedFile(targetAbs, MAX_SPOKE_FILE_BYTES, safeRel);
      nextContent = `${buf.toString('utf8')}${args.content}`;
    }
    scaffoldMod.writeFileAtomicSecure(targetAbs, nextContent);

    return {
      output: JSON.stringify({
        ok: true,
        path: safeRel,
        mode,
        bytesWritten: Buffer.byteLength(args.content, 'utf8'),
      }),
    };
  }

  /**
   * 工具 4：`edit_file` 对授权工作区内已有文本文件执行精确片段替换并原子落盘。
   * @param args 包含 `path`、`target`（兼容 `oldText`）、`replacement`（兼容 `newText`）及 `replaceAll` 的参数对象。
   * @returns JSON 格式修改统计。
   */
  private async runEditFile(args: Record<string, unknown>): Promise<{ output: string }> {
    const realRoot = this.getWorkspaceRootReal();
    const safeRel = assertSafeRelativeInput(args.path, false);
    if (hasGitPathSegment(safeRel) || isSensitiveBasename(safeRel)) {
      throw new security.SecurityError('SEC-03', 403, `禁止编辑受保护 .git 目录或敏感配置文件：${safeRel}`);
    }
    assertNoSymlinkInRelativeSegments(realRoot, safeRel);
    const realFile = security.resolveSafeWorkspacePath(realRoot, safeRel);
    if (hasGitPathSegment(path.relative(realRoot, realFile)) || isSensitiveBasename(realFile)) {
      throw new security.SecurityError('SEC-03', 403, `禁止编辑受保护 .git 目录或敏感配置文件：${safeRel}`);
    }

    const rawTarget = args.target ?? args.oldText;
    const rawReplacement = args.replacement ?? args.newText;
    if (typeof rawTarget !== 'string' || rawTarget.length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'edit_file 必须提供非空 target 字符串');
    }
    if (typeof rawReplacement !== 'string') {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'edit_file 必须提供字符串 replacement');
    }

    const { buf } = openAndReadBoundedFile(realFile, MAX_SPOKE_FILE_BYTES, safeRel);
    if (buf.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
      throw new typesMod.PeerNodeError(415, 'BINARY_FILE', `检测到二进制文件，拒绝按文本编辑：${safeRel}`);
    }
    const currentText = buf.toString('utf8');
    const occurrences = currentText.split(rawTarget).length - 1;
    if (occurrences === 0) {
      throw new typesMod.PeerNodeError(404, 'TARGET_NOT_FOUND', `在 ${safeRel} 中未找到待替换片段`);
    }

    const replaceAll = args.replaceAll === true;
    if (!replaceAll && occurrences > 1) {
      throw new typesMod.PeerNodeError(
        409,
        'AMBIGUOUS_TARGET',
        `在 ${safeRel} 中匹配到 ${String(occurrences)} 处目标文本，请提供更精确上下文或传 replaceAll: true`,
      );
    }

    let updatedText = currentText.replace(rawTarget, rawReplacement);
    let replacements = 1;
    if (replaceAll) {
      updatedText = currentText.split(rawTarget).join(rawReplacement);
      replacements = occurrences;
    }
    scaffoldMod.writeFileAtomicSecure(realFile, updatedText);

    return {
      output: JSON.stringify({
        ok: true,
        path: safeRel,
        replacements,
        bytesWritten: Buffer.byteLength(updatedText, 'utf8'),
      }),
    };
  }

  /**
   * 工具 5：`run_command` 在锁死工作区根目录 `cwd` 内以 `shell: false` 执行白名单只读命令（支持中止与进程树清理）。
   * @param args 包含 `bin`/`argv` 或受限 `command` 与可选 `timeoutMs` 的参数对象。
   * @param callTimeoutMs 上层协议传递的可选超时毫秒数。
   * @param signal 可选外部中止控制信号。
   * @returns JSON 格式命令退出码与合并输出快照（不暴露宿主机绝对路径）。
   */
  private async runBoundedCommand(
    args: Record<string, unknown>,
    callTimeoutMs: number | undefined,
    signal: AbortSignal,
  ): Promise<{ output: string; truncated?: boolean }> {
    const { bin, argv } = parseAndValidateRunCommand(args);

    let timeoutMs = DEFAULT_CMD_TIMEOUT_MS;
    let reqTimeout = callTimeoutMs;
    if (typeof args.timeoutMs === 'number') {
      reqTimeout = args.timeoutMs;
    }
    if (typeof reqTimeout === 'number' && Number.isFinite(reqTimeout) && reqTimeout > 0) {
      timeoutMs = Math.max(MIN_CMD_TIMEOUT_MS, Math.min(Math.floor(reqTimeout), MAX_CMD_TIMEOUT_MS));
    }

    const realCwd = this.getWorkspaceRootReal();
    const realDataDir = fs.realpathSync(this.ctx.resources.root);
    let executablePath = resolveExecutableOnSafePath(bin, realCwd, realDataDir);
    if (executablePath === undefined && this.spawnCommandImpl !== undefined) {
      executablePath = bin;
    }
    if (executablePath === undefined) {
      return {
        output: JSON.stringify({
          ok: false,
          exitCode: null,
          timedOut: false,
          aborted: false,
          truncated: false,
          durationMs: 0,
          output: `未在系统 PATH 中找到可执行文件：${bin}`,
        }),
      };
    }
    if (signal.aborted) {
      return {
        output: JSON.stringify({
          ok: false,
          exitCode: null,
          timedOut: false,
          aborted: true,
          truncated: false,
          durationMs: 0,
          output: 'aborted',
        }),
      };
    }

    const isWin = process.platform === 'win32';
    const startedAt = Date.now();
    const spawnFn: SpokeCommandSpawnFn = this.spawnCommandImpl ?? childProcess.spawn;

    return new Promise((resolve) => {
      const child = spawnFn(executablePath, [...argv], {
        cwd: realCwd,
        env: buildSanitizedChildEnv(),
        shell: false,
        windowsHide: true,
        detached: !isWin,
      });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      /** 截断收集子进程 stdout/stderr 数据流，防止无限输出打爆内存。 */
      const collectChunk = (chunk: Buffer): void => {
        if (truncated) return;

        const remaining = MAX_CMD_OUTPUT_BYTES - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        if (chunk.byteLength > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
          return;
        }
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      };

      child.stdout?.on('data', collectChunk);
      child.stderr?.on('data', collectChunk);

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildTree(child);
      }, timeoutMs);

      /** 收到上层取消信号时立即强杀子进程树。 */
      const onAbort = (): void => {
        aborted = true;
        terminateChildTree(child);
      };
      signal.addEventListener('abort', onAbort, { once: true });

      /** 统一收敛结束返回结构并清理超时定时器与中止监听器。 */
      const finish = (exitCode: number | null, errDetail?: string): void => {
        if (settled) return;

        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const rawOut = Buffer.concat(chunks).toString('utf8');
        let combined = security.maskInlineSecrets(rawOut);
        if (errDetail !== undefined && errDetail.length > 0 && combined.length === 0) {
          combined = errDetail;
        }
        resolve({
          output: JSON.stringify({
            ok: exitCode === 0 && !timedOut && !aborted && errDetail === undefined,
            exitCode,
            timedOut,
            aborted,
            truncated,
            durationMs: Date.now() - startedAt,
            output: combined,
          }),
          truncated,
        });
      };

      child.on('error', (spawnErr) => {
        finish(null, spawnErr.message);
      });
      child.on('close', (code) => {
        if (timedOut || aborted || !isWin) {
          terminateChildTree(child);
        }
        finish(code);
      });
    });
  }

  /**
   * 读取 Spoke 本地兜底记忆 JSONL 记录列表（完全隔离于 Hub 记忆库）。
   * @returns 当前节点可见的兜底记忆条目数组。
   */
  private readFallbackMemoryEntries(): FallbackMemoryRecord[] {
    const filePath = path.join(this.ctx.resources.root, 'peers', 'spoke-memory.jsonl');
    if (!fs.existsSync(filePath)) return [];

    const out: FallbackMemoryRecord[] = [];
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/u);
    for (const line of lines) {
      if (line.trim().length === 0) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (checks.isRecord(parsed) && typeof parsed.content === 'string') {
          out.push(parsed as unknown as FallbackMemoryRecord);
        }
      } catch {
        //G 跳过损坏单行而不影响其他记忆条目恢复。
      }
    }
    return out;
  }

  /**
   * 检索当前 Spoke 节点 `memory/*.md` 历史专题文件（3 目录连续性架构按需调取）。
   * @param query 检索关键词。
   * @returns 按相关性排序的文件命中数组。
   */
  private searchContextMemoryMarkdown(
    query: string,
  ): Array<{ readonly docId: string; readonly title: string; readonly content: string; readonly score: number }> {
    const ctxDir = this.getContextDirReal();
    const memoryDir = path.join(ctxDir, 'memory');
    if (!fs.existsSync(memoryDir)) return [];

    const qLower = query.toLowerCase();
    const terms = qLower.split(/\s+/u).filter((t) => t.length > 0);
    const hits: Array<{ docId: string; title: string; content: string; score: number }> = [];

    let totalBytesRead = 0;
    for (const entry of fs.readdirSync(memoryDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) {
        continue;
      }
      if (hits.length >= 50 || totalBytesRead >= MAX_SCAN_TOTAL_BYTES) {
        break;
      }
      const fileAbs = path.join(memoryDir, entry.name);
      try {
        const realFile = fs.realpathSync(fileAbs);
        assertContainedRealPath(ctxDir, realFile, entry.name);
        const { buf } = openAndReadBoundedFile(realFile, MAX_SPOKE_FILE_BYTES, entry.name);
        totalBytesRead += buf.byteLength;
        const body = buf.toString('utf8');
        const matched = scoreAndSnippetMarkdown(body, qLower, terms);
        if (matched !== undefined) {
          hits.push({
            docId: `memory-md:${entry.name}`,
            title: `memory/${entry.name}`,
            content: matched.snippet,
            score: matched.score,
          });
        }
      } catch {
        //G 越界、超限或不可读条目安全跳过。
      }
    }
    return hits;
  }

  /**
   * 工具 6：`memory_search` 在 Spoke 本地隔离作用域与 `memory/*.md` 中检索历史记忆。
   * @param args 包含 `query` 与可选 `limit`/`tags` 的参数对象。
   * @returns JSON 格式检索结果。
   */
  private async runMemorySearch(args: Record<string, unknown>): Promise<{ output: string }> {
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'memory_search 的 query 必须为非空字符串');
    }

    const query = args.query.trim();
    const spokeScope = `peer-spoke:${this.nodeId}`;
    let limit = 10;
    if (typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit >= 1) {
      limit = Math.min(Math.floor(args.limit), 50);
    }

    const tagsFilter: string[] = [];
    if (Array.isArray(args.tags)) {
      for (const item of args.tags) {
        if (typeof item === 'string' && item.trim().length > 0) {
          tagsFilter.push(item.trim().toLowerCase());
        }
      }
    }

    let searchTags: readonly string[] | undefined;
    if (tagsFilter.length > 0) {
      searchTags = tagsFilter;
    }

    const mdHits = this.searchContextMemoryMarkdown(query);
    const memorySvc = this.ctx.get('memory');
    if (memorySvc !== undefined) {
      const searchRes = await memorySvc.search({
        query,
        scope: spokeScope,
        tags: searchTags,
        limit,
        useVgr: false,
      });
      const combined = [...searchRes.items, ...mdHits].slice(0, limit);
      return {
        output: JSON.stringify({
          ok: true,
          backend: 'memory',
          scope: spokeScope,
          total: combined.length,
          items: combined,
        }),
      };
    }

    //M 未挂载 SQLite `memory` 插件时，安全回退检索本机 JSONL 存储与 `memory/*.md`。
    const qLower = query.toLowerCase();
    const terms = qLower.split(/\s+/u).filter((t) => t.length > 0);
    const allRecords = this.readFallbackMemoryEntries().filter((rec) => rec.scope === spokeScope);
    const fallbackHits: Array<FallbackMemoryRecord & { readonly score: number }> = [];

    for (const rec of allRecords) {
      if (tagsFilter.length > 0) {
        const tagSet = new Set(rec.tags.map((t) => t.toLowerCase()));
        if (!tagsFilter.every((reqTag) => tagSet.has(reqTag))) {
          continue;
        }
      }
      const haystack = `${rec.title}\n${rec.content}\n${rec.tags.join(' ')}`.toLowerCase();
      let score = 0;
      if (haystack.includes(qLower)) {
        score += 10;
      }
      for (const term of terms) {
        if (haystack.includes(term)) {
          score += 3;
        }
      }
      if (score > 0) {
        fallbackHits.push({ ...rec, score });
      }
    }

    fallbackHits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    const items = [...fallbackHits, ...mdHits].slice(0, limit);
    return {
      output: JSON.stringify({
        ok: true,
        backend: 'jsonl-fallback',
        scope: spokeScope,
        total: items.length,
        items,
      }),
    };
  }

  /**
   * 工具 7：`memory_save` 将记忆写入 Spoke 本地隔离作用域（绝不写入 Hub）。
   * @param args 包含 `content` 与可选 `title`/`tags`/`docId` 的参数对象。
   * @returns JSON 格式保存结果。
   */
  private async runMemorySave(args: Record<string, unknown>): Promise<{ output: string }> {
    if (typeof args.content !== 'string' || args.content.trim().length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'memory_save 的 content 必须为非空字符串');
    }

    const spokeScope = `peer-spoke:${this.nodeId}`;
    let cleanTitle = '';
    if (typeof args.title === 'string') {
      cleanTitle = security.maskInlineSecrets(args.title.trim());
    }
    const cleanContent = security.maskInlineSecrets(args.content.trim());
    const docPrefix = `${spokeScope}:`;
    let cleanDocId = `${docPrefix}mem_${crypto.randomUUID()}`;
    if (typeof args.docId === 'string' && args.docId.trim().length > 0) {
      const rawDocId = args.docId.trim();
      if (rawDocId.startsWith(docPrefix)) {
        cleanDocId = rawDocId;
      }
      if (!rawDocId.startsWith(docPrefix)) {
        cleanDocId = `${docPrefix}${rawDocId}`;
      }
    }

    const cleanTags: string[] = [];
    if (Array.isArray(args.tags)) {
      for (const t of args.tags) {
        if (typeof t === 'string' && t.trim().length > 0) {
          cleanTags.push(t.trim());
        }
      }
    }

    const memorySvc = this.ctx.get('memory');
    if (memorySvc !== undefined) {
      const saved = await memorySvc.put({
        docId: cleanDocId,
        scope: spokeScope,
        title: cleanTitle,
        content: cleanContent,
        tags: cleanTags,
        source: `peer-spoke:${this.nodeId}`,
      });
      return {
        output: JSON.stringify({
          ok: true,
          backend: 'memory',
          docId: saved.docId,
          scope: saved.scope,
          title: saved.title,
          tags: saved.tags,
        }),
      };
    }

    const peersDir = path.join(this.ctx.resources.root, 'peers');
    fs.mkdirSync(peersDir, { recursive: true });
    const filePath = path.join(peersDir, 'spoke-memory.jsonl');
    const now = Date.now();
    const record: FallbackMemoryRecord = {
      docId: cleanDocId,
      scope: spokeScope,
      title: cleanTitle,
      content: cleanContent,
      tags: cleanTags,
      createdAt: now,
      updatedAt: now,
    };
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });

    return {
      output: JSON.stringify({
        ok: true,
        backend: 'jsonl-fallback',
        docId: record.docId,
        scope: record.scope,
        title: record.title,
        tags: record.tags,
      }),
    };
  }

  /**
   * 递归扫描单个 Markdown 根目录并收集匹配知识库文档（严格限制实路径边界与单文件大小）。
   * @param rootDir 检索根目录。
   * @param sourcePrefix 输出文件名展示前缀。
   * @param queryLower 小写查询串。
   * @param terms 关键词列表。
   * @param out 收集命中结果的数组。
   */
  private scanMarkdownRoot(
    rootDir: string,
    sourcePrefix: string,
    queryLower: string,
    terms: readonly string[],
    out: Array<{ file: string; score: number; snippet: string }>,
  ): void {
    if (!fs.existsSync(rootDir)) return;

    const realRoot = fs.realpathSync(rootDir);
    const visitedDirs = new Set<string>();
    const budget = { filesVisited: 0, totalBytes: 0 };

    const walk = (dirAbs: string, relPrefix: string, depth: number): void => {
      if (depth > MAX_SCAN_DEPTH) return;

      if (budget.filesVisited >= MAX_SCAN_FILES || budget.totalBytes >= MAX_SCAN_TOTAL_BYTES) {
        return;
      }

      let dirStat: fs.Stats;
      try {
        dirStat = fs.statSync(dirAbs);
      } catch {
        return;
      }
      if (!dirStat.isDirectory()) return;

      const dirKey = `${String(dirStat.dev)}:${String(dirStat.ino)}`;
      if (visitedDirs.has(dirKey)) return;

      visitedDirs.add(dirKey);
      const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
      for (const entry of entries) {
        if (budget.filesVisited >= MAX_SCAN_FILES || budget.totalBytes >= MAX_SCAN_TOTAL_BYTES) {
          break;
        }
        const entryAbs = path.join(dirAbs, entry.name);
        let nextRel = entry.name;
        if (relPrefix.length > 0) {
          nextRel = `${relPrefix}/${entry.name}`;
        }
        let realEntry: string;
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(entryAbs);
          if (lstat.isSymbolicLink()) {
            continue;
          }
          realEntry = fs.realpathSync(entryAbs);
          assertContainedRealPath(realRoot, realEntry, nextRel);
        } catch {
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(realEntry);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          walk(realEntry, nextRel, depth + 1);
          continue;
        }
        if (!stat.isFile()) {
          continue;
        }
        const lowerName = entry.name.toLowerCase();
        if (!lowerName.endsWith('.md') && !lowerName.endsWith('.markdown')) {
          continue;
        }
        if (stat.size > MAX_SPOKE_FILE_BYTES) {
          continue;
        }
        budget.filesVisited += 1;
        try {
          const { buf } = openAndReadBoundedFile(realEntry, MAX_SPOKE_FILE_BYTES, nextRel);
          budget.totalBytes += buf.byteLength;
          const text = buf.toString('utf8');
          const matched = scoreAndSnippetMarkdown(text, queryLower, terms);
          if (matched !== undefined) {
            let displayFile = nextRel;
            if (sourcePrefix.length > 0) {
              displayFile = `${sourcePrefix}/${nextRel}`;
            }
            out.push({ file: displayFile, score: matched.score, snippet: matched.snippet });
          }
        } catch {
          //G 跳过不可读、FIFO 或多硬链接文件。
        }
      }
    };

    walk(realRoot, '', 0);
  }

  /**
   * 工具 8：`kb_search` 在 Spoke 本地 `<dataDir>/knowledge/`（支持 `kb_dirs` 局部限定）及 `skills/*.md` 检索 Markdown 知识文档。
   * @param args 包含 `query` 与可选 `limit` 的参数对象。
   * @returns JSON 格式检索匹配文件与摘要片段列表。
   */
  private async runKbSearch(args: Record<string, unknown>): Promise<{ output: string }> {
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'kb_search 的 query 必须为非空字符串');
    }

    const query = args.query.trim();
    const queryLower = query.toLowerCase();
    const terms = queryLower.split(/\s+/u).filter((t) => t.length > 0);
    let limit = 10;
    if (typeof args.limit === 'number' && Number.isFinite(args.limit) && args.limit >= 1) {
      limit = Math.min(Math.floor(args.limit), 50);
    }

    const hits: Array<{ file: string; score: number; snippet: string }> = [];
    const kbRoot = path.join(this.ctx.resources.root, 'knowledge');
    if (this.configuredKbDirs === undefined) {
      this.scanMarkdownRoot(kbRoot, '', queryLower, terms, hits);
    }
    if (this.configuredKbDirs !== undefined && fs.existsSync(kbRoot)) {
      const realKbRoot = fs.realpathSync(kbRoot);
      for (const subDir of this.configuredKbDirs) {
        try {
          const safeSub = assertSafeRelativeInput(subDir, false);
          const candidate = security.resolveSafeWorkspacePath(realKbRoot, safeSub);
          this.scanMarkdownRoot(candidate, safeSub, queryLower, terms, hits);
        } catch {
          //G 越界或不存在的 kb_dirs 子目录跳过。
        }
      }
    }

    const ctxSkillsRoot = path.join(this.getContextDirReal(), 'skills');
    this.scanMarkdownRoot(ctxSkillsRoot, 'skills', queryLower, terms, hits);

    hits.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
    const items = hits.slice(0, limit);
    return {
      output: JSON.stringify({
        ok: true,
        query,
        total: items.length,
        items,
      }),
    };
  }
}
